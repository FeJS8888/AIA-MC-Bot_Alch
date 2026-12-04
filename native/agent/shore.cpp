#include "engine.hpp"
namespace mc {
// Use the shoreline placement rules only here. Normal construction must still
// reject occupied cells: only plain surface water may be displaced for a step.
static bool addShoreStep(Engine& e,P feet,J& recovery,std::set<P>& rejected){
  if(recovery.value("stepsPlaced",0)>=2)return false;
  auto inv=e.inventory();std::string material;
  for(auto n:{"cobblestone","cobbled_deepslate","dirt","netherrack"})if(e.count(inv,n)>0){material=n;break;}
  if(material.empty())return false;
  // Top surface at the current foot level or one step up, never a two-high lip.
  for(int dy:{0,-1})for(P d:dirs){
    P q=add(feet,{d[0],dy,d[2]}),top=add(q,{0,1,0}),head=add(q,{0,2,0});
    if(rejected.count(q)||e.protectedAt(q))continue;
    std::vector<P> probes{q,top,head,add(q,{0,-1,0})};for(P side:dirs)probes.push_back(add(q,side));
    e.observe(probes,true);
    auto n=name(e.block(q));auto below=e.block(add(q,{0,-1,0}));
    bool surfaceWater=n=="water"||n=="flowing_water";
    bool airAboveWater=air(e.block(q))&&(name(below)=="water"||name(below)=="flowing_water");
    if((!surfaceWater&&!airAboveWater)||!air(e.block(top))||!air(e.block(head)))continue;
    // Attach to observed natural terrain, never to a plant or a guessed face.
    const auto unsafe=[](const J& b){const auto n=name(b);return n.empty()||n=="void_air"||n=="lava"||n=="flowing_lava"||n=="magma_block"||n=="campfire"||n=="soul_campfire"||n=="cactus";};
    bool face=terrain(below),danger=unsafe(below);
    for(P side:dirs){auto b=e.block(add(q,side));face|=terrain(b);danger|=unsafe(b);}
    if(!face||danger)continue;
    auto now=e.status(false);P body=point(now["pos"]);
    if(body!=feet||now.value("submerged",false)||!now.value("in_water",false))return false;
    try{
      e.api("place",{{"item",material},{"pos",jp(q)}});
      if(name(e.block(q,true))!=material)throw Failure("place_not_applied","服务端未确认踏脚块");
    }catch(const Failure& ex){
      static const std::set<std::string> local={"no_support","occupied","blocked_by_self","out_of_range","out_of_reach","no_path","path_not_found","not_visible","no_line_of_sight","place_failed","place_not_applied","protected_region","missing_item"};
      if(!local.count(ex.code))throw;
      rejected.insert(q);e.progress("shore_step_unavailable",{{"target",jp(q)},{"code",ex.code}});continue;
    }
    recovery["stepsPlaced"]=recovery.value("stepsPlaced",0)+1;recovery["lastStep"]=jp(q);e.save();
    e.progress("shore_step_placed",{{"target",jp(q)},{"item",material}});return true;
  }
  return false;
}
J Engine::reachShore(){
  const bool previous=rescue;struct Restore{bool& flag;bool value;~Restore(){flag=value;}} restore{rescue,previous};rescue=true;
  auto s=status(false);auto& recovery=state["shoreRecovery"];
  if(!recovery.is_object()||!recovery.value("active",false)||recovery.value("dimension",std::string())!=dimension)recovery={{"active",true},{"entry",s["pos"]},{"dimension",dimension},{"visited",J::object()},{"at",wallms()}};
  const P entry=point(recovery["entry"]);std::set<std::pair<P,P>> blocked;
  auto water=[](const J& b){auto n=name(b);return n=="water"||n=="flowing_water"||n=="bubble_column"||n=="seagrass"||n=="tall_seagrass"||n=="kelp"||n=="kelp_plant";};
  int legs=0,stalled=0,localLegs=0;P localOrigin=point(s["pos"]);std::set<P> rejectedLandings,rejectedSteps;
  while(true){
    s=status(false);if(s.value("in_lava",false))throw Failure("survival_priority","寻找岸边途中遇到岩浆");
    if(s.value("submerged",false)){breathe();s=status(false);}
    P feet=point(s["pos"]);
    if(std::abs(feet[0]-localOrigin[0])+std::abs(feet[2]-localOrigin[2])>=2){localOrigin=feet;localLegs=0;stalled=0;}
    if(!s.value("in_water",false)&&stand(feet)){
      api("posture",{{"jump",false},{"sneak",false},{"shield",false}});
      if(!s.value("on_ground",false)){api("control",{{"sneak",true},{"ms",150},{"stop_on",J::array()}});continue;}
      recovery["active"]=false;recovery["landedAt"]=wallms();recovery["land"]=s["pos"];state["breathing"]["holdingFloat"]=false;
      state["anchors"]["最近上岸点"]={{"pos",jp(feet)},{"dimension",dimension},{"verifiedAt",wallms()}};save();
      progress("shore_reached",{{"pos",s["pos"]},{"legs",legs}});return {{"breathing",true},{"onLand",true},{"pos",s["pos"]},{"legs",legs}};
    }
    api("posture",{{"jump",true},{"sneak",false},{"shield",false}});state["breathing"]["holdingFloat"]=true;
    auto& visited=recovery["visited"];if(!visited.is_object())visited=J::object();visited[std::to_string(feet[0])+":"+std::to_string(feet[2])]=wallms();
    std::map<P,P> parent;std::set<P> seen{feet};std::vector<P> frontier{feet},swimCells{feet};P goal{},advance=feet;bool land=false;double best=-1e100;
    // Try the footing we just built before steering back toward the bank
    // that was geometrically valid but physically impossible to climb.
    if(recovery.contains("lastStep")){
      P step=point(recovery["lastStep"]),onto=add(step,{0,1,0});
      if(std::abs(onto[0]-feet[0])+std::abs(onto[2]-feet[2])==1&&std::abs(onto[1]-feet[1])<=1&&
         !blocked.count({feet,onto})&&stand(onto)){goal=onto;parent[onto]=feet;land=true;}
    }
    // Search observed swimming cells and actual supported dry land together.
    // A water-to-land route never goes through the floor-only walking A*.
    while(!frontier.empty()&&!land){
      std::map<P,P> sources;std::vector<P> cells,points;
      for(P from:frontier)for(P d:std::array<P,5>{P{1,0,0},P{-1,0,0},P{0,0,1},P{0,0,-1},P{0,0,0}})for(int dy:{0,1,-1}){P q=add(from,{d[0],dy,d[2]});if(seen.count(q)||sources.count(q)||blocked.count({from,q})||std::abs(q[0]-feet[0])+std::abs(q[2]-feet[2])>10||std::abs(q[1]-feet[1])>2)continue;sources[q]=from;cells.push_back(q);for(int y=-1;y<=1;y++)points.push_back(add(q,{0,y,0}));}
      if(cells.empty())break;observe(points);std::vector<P> next;
      for(P q:cells){seen.insert(q);auto floor=block(add(q,{0,-1,0}));bool dry=!water(floor)&&support(floor)&&passable(block(q))&&passable(block(add(q,{0,1,0})));
        bool swim=air(block(add(q,{0,1,0})))&&(water(block(q))||(air(block(q))&&water(block(add(q,{0,-1,0})))));
        if(!dry&&!swim)continue;parent[q]=sources[q];if(dry){goal=q;land=true;break;}next.push_back(q);swimCells.push_back(q);
        std::string key=std::to_string(q[0])+":"+std::to_string(q[2]);int horizontal=std::abs(q[0]-feet[0])+std::abs(q[2]-feet[2]);
        if(horizontal>=8&&!visited.contains(key)){double score=horizontal+std::hypot(double(q[0]-entry[0]),double(q[2]-entry[2]))*.25-std::abs(q[1]-feet[1])*.2;if(score>best){best=score;advance=q;}}
      }
      frontier=next;
    }
    if(!land||stalled>=2||localLegs>=5){
      // A solid bank is useful support, not a reason to stay in the water.
      // Cut a one-cell landing with two-block clearance above the waterline,
      // keeping its floor intact. Ordinary excavation still enforces all
      // liquid boundaries: the lake-facing side must be air at cut height.
      struct Landing {P p;int cuts;double score;};std::vector<Landing> candidates;std::set<P> inspected;
      auto cuttable=[&](const J& b){return air(b)||(terrain(b)&&b.value("diggable",true)&&!important(b));};
      auto validLanding=[&](P q,bool fresh=false){
        P head=add(q,{0,1,0}),floor=add(q,{0,-1,0}),roof=add(q,{0,2,0});std::vector<P> checks{floor,q,head,roof};
        for(P r:{q,head})for(P d:dirs)checks.push_back(add(r,d));observe(checks,fresh);
        auto base=block(floor),top=block(roof);const auto baseName=name(base);
        if(!support(base)||water(base)||baseName=="magma_block"||baseName=="campfire"||baseName=="soul_campfire"||baseName=="cactus"||baseName=="powder_snow")return false;
        if(name(top).empty()||name(top)=="void_air"||falling(top)||liquid(top)||water(top))return false;
        for(P r:{q,head}){
          auto b=block(r);if(!cuttable(b)||(!air(b)&&protectedAt(r)))return false;
          for(P d:dirs){auto side=block(add(r,d));if(name(side).empty()||name(side)=="void_air"||liquid(side)||water(side))return false;}
        }
        return true;
      };
      std::vector<P> nearbyLandings,landingChecks;
      for(P from:swimCells)for(P d:dirs)for(int dy:{0,1}){
        if(std::abs(from[0]-feet[0])+std::abs(from[2]-feet[2])>1)continue;
        const int surface=from[1]+(water(block(from))?1:0);P q=add(from,{d[0],dy,d[2]});
        if(q[1]>surface||!inspected.insert(q).second||rejectedLandings.count(q)||distance(feet,add(q,{0,1,0}))>4.5)continue;
        nearbyLandings.push_back(q);for(int y=-1;y<=2;y++)landingChecks.push_back(add(q,{0,y,0}));
        for(P r:{q,add(q,{0,1,0})})for(P side:dirs)landingChecks.push_back(add(r,side));
      }
      observe(landingChecks,true);
      for(P q:nearbyLandings){
        if(!validLanding(q))continue;int cuts=!air(block(q))+!air(block(add(q,{0,1,0})));if(!cuts)continue;
        candidates.push_back({q,cuts,distance(feet,q)+cuts*.6+std::abs(q[1]-feet[1])*.4});
      }
      std::stable_sort(candidates.begin(),candidates.end(),[](const Landing&a,const Landing&b){return a.score<b.score;});bool opened=false;
      for(const auto& candidate:candidates){
        P q=candidate.p,head=add(q,{0,1,0});if(!validLanding(q,true))continue;
        recovery["status"]="excavating_landing";recovery["landingExcavation"]={{"target",jp(q)},{"floor",jp(add(q,{0,-1,0}))},{"startedAt",wallms()},{"complete",false}};save();
        progress("shore_landing_plan",{{"target",jp(q)},{"cuts",candidate.cuts},{"pos",s["pos"]}});
        auto cut=[&](P r){
          const auto b=block(r,true);
          if(air(b))return;
          const auto material=name(b);
          static const std::set<std::string> soft={"dirt","grass_block","coarse_dirt","rooted_dirt","clay","sand","red_sand","gravel"};
          if(!soft.count(material)){
            tool(false,material);
            if(preferredTool.empty())throw Failure("missing_tool","开凿岩石岸边需要镐");
          }
          dig(r,true,false,false);
          progress("shore_landing_cut",{{"pos",jp(r)},{"target",jp(q)}});
        };
        try{
          try{cut(head);}catch(const Failure&e){if(!std::set<std::string>{"not_visible","no_line_of_sight"}.count(e.code))throw;cut(q);cut(head);}
          cut(q);if(!stand(q))throw Failure("unsafe_navigation","上岸落脚点开挖后仍未确认实体支撑和净空");
          recovery["landingExcavation"]["complete"]=true;recovery["landingExcavation"]["confirmedAt"]=wallms();save();
          blocked.clear();opened=true;progress("shore_landing_excavated",{{"target",jp(q)},{"floor",jp(add(q,{0,-1,0}))},{"pos",status(false)["pos"]}});break;
        }catch(const Failure&e){
          if(!std::set<std::string>{"missing_tool","insufficient_tool_tier","unsafe_excavation","falling_block_risk","out_of_reach","out_of_range","not_visible","no_line_of_sight","protected_workarea","protected_region","undiggable","dig_unconfirmed","dig_not_applied","unsafe_navigation"}.count(e.code))throw;
          rejectedLandings.insert(q);recovery["landingExcavation"]["error"]=e.code;save();progress("shore_landing_unavailable",{{"target",jp(q)},{"code",e.code}});
        }
      }
      if(opened||addShoreStep(*this,feet,recovery,rejectedSteps)){blocked.clear();stalled=0;localLegs=0;continue;}
      // A small pool can have no dry cell and no distant exploration frontier.
      // Swim into working range of an observed bank before declaring it blocked.
      if(!land){for(P from:swimCells){int range=std::abs(from[0]-feet[0])+std::abs(from[2]-feet[2]);
        if(range<=1||visited.contains(std::to_string(from[0])+":"+std::to_string(from[2])))continue;
        P lip=water(block(from))?add(from,{0,1,0}):from;
        if(std::any_of(dirs.begin(),dirs.end(),[&](P d){return terrain(block(add(lip,d)));})){advance=from;break;}
      }}
      if((!land&&advance==feet)||localLegs>=10){recovery["status"]="blocked";recovery["lastPos"]=s["pos"];save();throw Failure("no_shore_route","游动、开凿和辅助垫脚均未能上岸，保持浮面",{{"pos",s["pos"]},{"searchedCells",seen.size()},{"landingCandidates",candidates.size()},{"stepsPlaced",recovery.value("stepsPlaced",0)}});}if(!land)goal=advance;
    }
    std::vector<P> path;for(P q=goal;q!=feet;q=parent.at(q))path.push_back(q);std::reverse(path.begin(),path.end());
    P direction{};for(int a=0;a<3;a++)direction[a]=path.front()[a]-feet[a];size_t last=0;
    for(size_t i=1;i<path.size();i++){P d{};for(int a=0;a<3;a++)d[a]=path[i][a]-path[i-1][a];if(d!=direction||distance(feet,path[i])>8)break;last=i;}
    P target=path[last];recovery["target"]=jp(target);recovery["lastPos"]=s["pos"];recovery["status"]="swimming_to_shore";save();
    progress("shore_swim",{{"target",jp(target)},{"knownLand",land?jp(goal):J()},{"pos",s["pos"]}});
    double bestRemaining=1e100;int unchanged=0;
    while(true){
      auto before=status(false);if(before.value("submerged",false)){breathe();break;}
      P actual=point(before["pos"]);if(!before.value("in_water",false)&&stand(actual))break;
      double dx=target[0]+.5-before["pos"][0].get<double>(),dz=target[2]+.5-before["pos"][2].get<double>(),horizontal=std::hypot(dx,dz);
      const double tolerance=land&&target==goal?.18:.4;
      const bool horizontalTransit=(!land||target!=goal)&&(target[0]!=feet[0]||target[2]!=feet[2]);
      if(horizontal<tolerance&&(horizontalTransit||before["pos"][1].get<double>()>=target[1]-.05))break;
      // An air-breathing eye can still leave the feet below the next swim
      // cell. A same-column upward leg needs an actual jump control too.
      api("control",{{"jump",true},{"forward",horizontal>=tolerance},{"yaw",std::atan2(-dx,-dz)},{"ms",std::clamp(int(horizontal/3.0*1000),150,900)},{"stop_on",J::array()}});
      auto after=status(false);double nextHorizontal=std::hypot(target[0]+.5-after["pos"][0].get<double>(),target[2]+.5-after["pos"][2].get<double>());
      const double rise=after["pos"][1].get<double>()-before["pos"][1].get<double>();
      // Bobbing or oscillating against a lip is not sustained progress.
      double remaining=nextHorizontal+(horizontalTransit?0.0:std::max(0.0,target[1]-after["pos"][1].get<double>()));
      if(remaining<bestRemaining-.03){bestRemaining=remaining;unchanged=0;}else ++unchanged;
      progress("shore_moving",{{"target",jp(target)},{"pos",after["pos"]}});
      if((nextHorizontal>=horizontal-.03&&rise<.05)||unchanged>=3){stalled++;P first=path.front();if(actual==feet)blocked.insert({feet,first});else {P d{direction[0],0,direction[2]};blocked.insert({actual,add(actual,d)});}break;}
    }
    legs++;localLegs++;if(visited.size()>8192)visited.erase(visited.begin());
  }
}
}
