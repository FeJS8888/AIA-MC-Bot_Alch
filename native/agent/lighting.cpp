#include "engine.hpp"
namespace mc {
void Engine::illuminate(P feet,P heading){
  auto& lights=state["mineLighting"];
  if(!lights.is_object())lights=J::object();
  const auto current=status(false);
  if(point(current["pos"])!=feet)return;
  const auto blockLight=current.value("block_light",J());
  const auto skyLight=current.value("sky_light",J());
  const auto isLight=[](const J& b){
    static const std::set<std::string> types={"torch","wall_torch","soul_torch","soul_wall_torch","lantern","soul_lantern"};
    return types.count(name(b))!=0;
  };
  constexpr int minLight=8;
  if(blockLight.is_number()&&blockLight.get<int>()>=minLight)return;
  if(current.value("is_day",false)&&skyLight.is_number()&&skyLight.get<int>()>=minLight)return;
  for(const auto& light:lights){
    if(light.value("dimension",std::string())!=dimension)continue;
    const P pos=point(light["pos"]);
    const bool recentlyPlaced=wallms()-light.value("verifiedAt",0LL)<1500;
    if(distance(pos,feet)<=(blockLight.is_number()?(recentlyPlaced?2:0):7)&&isLight(block(pos,true)))return;
  }

  auto inv=inventory();int torches=count(inv,"torch");
  const int fuel=count(inv,"coal")+count(inv,"charcoal");
  const int reserve=heading==P{0,0,0}?1:24;
  if(torches==0&&fuel>reserve){
    try{craft("torch",4);torches=count(inventory(),"torch");}
    catch(const Failure& e){if(e.code!="missing_ingredients"&&e.code!="missing_facility"&&e.code!="no_support")throw;}
  }
  if(torches==0)return;

  std::vector<P> sites;
  // Prefer the side of the route, then the floor in an open cavern.
  for(P d:dirs){
    if(heading!=P{0,0,0}&&d[0]*heading[0]+d[2]*heading[2]!=0)continue;
    sites.push_back(add(add(feet,d),{0,1,0}));
    sites.push_back(add(add(feet,d),{0,0,0}));
  }
  if(heading!=P{0,0,0})sites.push_back(add(feet,{-heading[0],0,-heading[2]}));
  const std::array<P,5> attachments={P{0,-1,0},dirs[0],dirs[1],dirs[2],dirs[3]};
  std::vector<P> probes;
  for(P q:sites){probes.push_back(q);for(P delta:attachments)probes.push_back(add(q,delta));}
  observe(probes,true);
  const auto attempt=[&](P q){
    try{
      place(q,"torch");
    }catch(const Failure& e){
      static const std::set<std::string> siteFailures={"no_support","occupied","out_of_reach","out_of_range","place_failed","place_not_applied","blocked_by_self","path_not_found","navigation_failed"};
      if(!siteFailures.count(e.code))throw;
      progress("lighting_deferred",{{"pos",jp(q)},{"code",e.code}});
      return false;
    }
    lights[dimension+":"+jp(q).dump()]={{"pos",jp(q)},{"dimension",dimension},{"verifiedAt",wallms()}};
    save();progress("mine_lighting",{{"pos",jp(q)},{"remaining",torches-1},{"blockLight",blockLight}});return true;
  };
  for(P q:sites){
    if(!blockLight.is_number()&&isLight(block(q)))return;
    if(protectedAt(q)||!air(block(q)))continue;
    if(std::any_of(attachments.begin(),attachments.end(),[&](P delta){return support(block(add(q,delta)));})&&attempt(q))return;
  }
  for(P d:dirs){
    const P wall=add(feet,d),q=add(wall,{0,1,0});
    const auto b=block(q);
    if(!support(block(wall))||!terrain(b)||important(b)||falling(b)||ends(name(b),"_ore")||protectedAt(q))continue;
    try{
      tool(false,name(b));dig(q,false,false,false);
    }catch(const Failure& e){
      if(e.code=="unsafe_excavation"||e.code=="falling_block_risk"||e.code=="missing_tool"||
         e.code=="out_of_reach"||e.code=="not_visible"||e.code=="no_line_of_sight")continue;
      throw;
    }
    if(attempt(q))return;
  }
}
}
