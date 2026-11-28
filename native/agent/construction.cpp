#include "engine.hpp"
namespace mc {
static bool buildObstruction(const Failure& error){
  static const std::set<std::string> codes={"path_not_found","navigation_failed","unreachable","unsafe_excavation","unsafe_navigation","falling_block_risk","protected_workarea","out_of_reach","out_of_range","no_progress","no_support","occupied","blocked_by_self","place_failed","place_not_applied","unsafe_workarea","missing_item","missing_ingredients","protected_region","dig_unconfirmed","not_visible","no_line_of_sight","dig_not_applied","stalled","no_path"};
  return codes.count(error.code)>0;
}
J Engine::buildWorkarea(const J& p){
  const P origin=point(status()["pos"]);
  const P preferred=direction(p);
  const std::string label=p.value("name",std::string("家"));
  auto& build=state["workareaBuilds"][label];
  const bool hasSavedBuild=build.is_object()&&build.value("dimension",dimension)==dimension&&build.contains("start")&&build.contains("direction");
  // Keep a single construction site per name. A navigation/API warning must
  // resume this exact geometry instead of selecting a fresh wall.
  if(hasSavedBuild&&build.value("complete",false)){
    for(auto& area:state["workareas"])if(area.value("name",std::string())==label&&area.value("dimension",std::string())==dimension)return area;
  }
  auto walls=hasSavedBuild?J::array():api("findBlocks",{{"types",J::array({"stone","deepslate","dirt","grass_block","cobblestone","cobbled_deepslate","tuff","granite","diorite","andesite","netherrack","calcite"})},{"radius",16},{"limit",64}}).value("blocks",J::array());
  std::vector<std::pair<P,P>> candidates;std::set<std::string> seen;
  const auto addCandidate=[&](P start,P d){
    if(distance(origin,start)>12)return;
    std::string key=jp(start).dump()+jp(d).dump();
    if(seen.insert(key).second)candidates.push_back({start,d});
  };
  if(!hasSavedBuild){
    if(p.contains("entrance"))addCandidate(point(p["entrance"]),preferred);
    for(P d:dirs)addCandidate(origin,d);
    for(const auto& wall:walls){
      if(!wall.contains("pos"))continue;
      P face=point(wall["pos"]);
      for(P d:dirs)addCandidate(add(face,{-d[0],0,-d[2]}),d);
    }
  }
  std::stable_sort(candidates.begin(),candidates.end(),[&](const auto&a,const auto&b){auto score=[&](const auto&c){P d=c.second;return distance(origin,c.first)+(d==preferred?0:0.25);};return score(a)<score(b);});
  struct Site{P start;P direction;int blocks;};std::vector<Site> sites;J rejected=J::array();
  std::vector<P> entrances;
  for(const auto& [start,d]:candidates)for(int y=-1;y<=1;y++)entrances.push_back(add(start,{0,y,0}));
  if(!entrances.empty())observe(entrances,true);
  int checked=0;
  for(const auto& [s,d]:candidates){
    if(!stand(s))continue;
    if(checked++==8)break;
    std::vector<P> volume;for(int a=1;a<=5;a++)for(int b=-2;b<=2;b++){P q=add(s,{d[0]*a+(-d[2])*b,0,d[2]*a+d[0]*b});for(int y=-1;y<=2;y++)volume.push_back(add(q,{0,y,0}));}observe(volume,true);
    bool ok=true;int solids=0,dug=0;std::string reason;
    for(int a=1;a<=5&&ok;a++)for(int b=-2;b<=2&&ok;b++){
      P q=add(s,{d[0]*a+(-d[2])*b,0,d[2]*a+d[0]*b});auto floor=block(add(q,{0,-1,0}));if(!support(floor)){ok=false;reason="洞室地面缺少连续支撑";break;}
      for(int y=0;y<2;y++){P c=add(q,{0,y,0});auto z=block(c);if(protectedAt(c)||(!air(z)&&(!terrain(z)||important(z)||!z.value("diggable",true)))){ok=false;reason="洞室内含保护区或不可安全开挖的方块";break;}if(!air(z)){dug++;if(a<=2)solids++;}}
      auto roof=block(add(q,{0,2,0}));if(!terrain(roof)||important(roof)){ok=false;reason="岩壁上方没有天然顶板";break;}
    }
    if(ok&&solids<8){ok=false;reason="候选点不是足够完整的天然岩壁";}
    if(ok)sites.push_back({s,d,dug});
    else if(rejected.size()<8)rejected.push_back({{"start",jp(s)},{"direction",jp(d)},{"reason",reason}});
  }
  if(sites.empty()&&!hasSavedBuild)return {{"warning",true},{"code","workarea_site_unavailable"},{"message","附近未发现可安全开凿的天然岩壁；保持当前位置，请改选路线或之后重试"},{"rejected",rejected}};
  // Candidate wall, two-block room, support, overhead cover, and materials
  // are all checked before the first terrain-changing API call.
  auto inv=inventory();
  P start{},v{};int solidToDig=0;bool selected=false;
  if(hasSavedBuild){start=point(build["start"]);v=point(build["direction"]);solidToDig=build.value("blocks",0);selected=true;}
  if(!selected)for(const auto& site:sites){try{navigate(site.start,false);start=site.start;v=site.direction;solidToDig=site.blocks;selected=true;break;}catch(const Failure&e){if(e.code!="path_not_found"&&e.code!="navigation_failed"&&e.code!="unreachable"&&e.code!="no_path"&&e.code!="stalled")throw;if(rejected.size()<16)rejected.push_back({{"start",jp(site.start)},{"direction",jp(site.direction)},{"reason",e.what()},{"code",e.code}});}}
  if(!selected)return {{"warning",true},{"code","workarea_site_unreachable"},{"message","附近岩壁结构合格，但洞口均无法安全到达；尚未开挖"},{"rejected",rejected}};
  if((!hasSavedBuild||build.value("phase",std::string("excavate"))=="excavate")&&solidToDig>0&&count(inv,"wooden_pickaxe")==0&&count(inv,"stone_pickaxe")==0&&count(inv,"iron_pickaxe")==0&&count(inv,"diamond_pickaxe")==0&&count(inv,"netherite_pickaxe")==0)return {{"warning",true},{"code","workarea_missing_tool"},{"message","找到可达的安全岩壁，但缺少镐；尚未开挖"},{"start",jp(start)},{"blocksToDig",solidToDig}};
  P side={-v[2],0,v[0]};
  if(!hasSavedBuild){build={{"name",label},{"dimension",dimension},{"start",jp(start)},{"direction",jp(v)},{"blocks",solidToDig},{"completed",0},{"phase","excavate"},{"complete",false}};save();}
  const auto roomCell=[&](int depth,int lateral,int dy=0){
    return add(start,{v[0]*depth+side[0]*lateral,dy,v[2]*depth+side[2]*lateral});
  };
  const P entrance=roomCell(1,0);
  const P home=roomCell(2,0);
  P low=roomCell(1,-2,-1),high=low;
  std::vector<P> cells;
  for(int depth=1;depth<=5;depth++)for(int lateral=-2;lateral<=2;lateral++){
    cells.push_back(roomCell(depth,lateral));
    for(int dy=-1;dy<=2;dy++){
      const P q=roomCell(depth,lateral,dy);
      for(int axis=0;axis<3;axis++){
        low[axis]=std::min(low[axis],q[axis]);
        high[axis]=std::max(high[axis],q[axis]);
      }
    }
  }
  J* knownArea=nullptr;
  for(auto& area:state["workareas"]){
    if(area.value("name",std::string())==label&&area.value("dimension",std::string())==dimension){knownArea=&area;break;}
  }
  J area=knownArea?*knownArea:J{{"createdAt",wallms()}};
  area.update({{"name",label},{"dimension",dimension},{"min",jp(low)},{"max",jp(high)},{"entrance",jp(entrance)},{"exit",jp(start)}});
  if(build.contains("facilities"))area["facilities"]=build["facilities"];
  if(!area.contains("facilities"))area["facilities"]=J::object();
  int completed=0;
  try{
    if(build.value("phase",std::string())=="excavate"){
      navigate(start,false);
      for(int depth=1;depth<=5;depth++){
        const P aisle=roomCell(depth,0);
        corridor(aisle,"",true);
        ++completed;
        for(int lateral:{-1,-2,1,2}){
          if(lateral==1)corridor(aisle,"",true);
          corridor(roomCell(depth,lateral),"",true);
          ++completed;
          build["completed"]=std::max(completed,build.value("completed",0));
          save();
          progress("build_workarea",{{"completed",completed},{"total",25}});
        }
        corridor(aisle,"",true);
      }
      for(P q:cells){
        if(!stand(q)||!support(block(add(q,{0,2,0}),true)))throw Failure("unsafe_workarea","洞室净空、地板或顶板未通过复核",{{"pos",jp(q)}});
      }
      navigate(start,false);
      build["phase"]="facilities";
      save();
    }
    completed=25;
    navigate(home,false);
    const std::array<P,3> furnishing={roomCell(3,-2),roomCell(4,-2),roomCell(4,2)};
    int index=0;
    for(std::string kind:{"crafting_table","furnace","chest"}){
      const P destination=furnishing[index++];
      if(area["facilities"].contains(kind)&&name(block(point(area["facilities"][kind]),true))==kind)continue;
      const bool placed=name(block(destination,true))==kind;
      if(!placed){
        // Crafting and installation are resumable independently. Build the
        // workshop shell first so its stone can also supply the furnace.
        if(count(inventory(),kind)<1)craft(kind,1);
        approach(destination,true);
        place(destination,kind);
      }
      area["facilities"][kind]=jp(destination);
      build["facilities"]=area["facilities"];
      save();
    }
    navigate(home,false);
    navigate(start,false);
  }catch(const Failure& e){
    if(!buildObstruction(e))throw;
    build["lastError"]={{"code",e.code},{"message",e.what()}};
    save();
    return {{"warning",true},{"code","workarea_incomplete"},{"message",e.what()},{"completed",std::max(completed,build.value("completed",0))},{"total",25},{"resume",true},{"error",e.code},{"details",e.details}};
  }
  if(knownArea)*knownArea=area;
  else state["workareas"].push_back(area);
  anchor({{"name",label},{"pos",jp(home)}});
  build["phase"]="complete";
  build["complete"]=true;
  save();
  return area;
}

J Engine::buildBase(const J& p){
  P feet=point(status()["pos"]);
  std::string label=p.value("name",std::string("临时基地"));if(label.empty())throw Failure("bad_args","基地需要名称");
  if(state["baseBuilds"].contains(label)&&state["baseBuilds"][label].value("complete",false)){
    for(auto& area:state["workareas"])if(area.value("name",std::string())==label&&area.value("dimension",std::string())==dimension&&area.contains("exit")&&area.contains("entrance")){
      P door=point(area["entrance"]),outside=point(area["exit"]);
      if(stand(door)&&stand(outside)&&air(block(door,true))&&air(block(add(door,{0,1,0}),true))){
        try{navigate(outside,false);return area;}
        catch(const Failure&e){if(!std::set<std::string>{"path_not_found","navigation_failed","unreachable","no_path","stalled","no_progress"}.count(e.code))throw;}
      }
    }
    if(state["baseBuilds"][label].value("dimension",std::string())==dimension){state["baseBuilds"][label]["complete"]=false;state["baseBuilds"][label]["phase"]="facilities";save();}
  }
  auto& build=state["baseBuilds"][label];
  const bool fresh=!build.is_object()||build.value("dimension",std::string())!=dimension||!build.contains("center");
  int width=std::clamp(p.value("width",5),3,9),depth=std::clamp(p.value("depth",5),3,9),wallHeight=std::clamp(p.value("wallHeight",3),2,5);
  std::string material=p.value("material",std::string());
  std::string style=p.value("style",std::string("plain"));
  if(!fresh){feet=point(build["center"]);width=build.value("width",width);depth=build.value("depth",depth);wallHeight=build.value("wallHeight",wallHeight);material=build.value("material",material);style=build.value("style",style);}
  else if(p.contains("center")){navigate(point(p["center"]));feet=point(status()["pos"]);}
  if(fresh)wallHeight=std::max(3,wallHeight);
  if(width%2==0||depth%2==0)throw Failure("bad_args","基地宽度和深度必须为奇数，便于保留中心落脚点");
  const int floorY=fresh?feet[1]-1:build.value("floorY",feet[1]-1),halfW=width/2,halfD=depth/2;
  if(material.empty())material=filler();else material=entityItem(material);
  P center=feet;const auto cell=[&](int dx,int dy,int dz){return P{center[0]+dx,floorY+dy,center[2]+dz};};
  P exitDir;
  if(!fresh&&build.contains("exitDir"))exitDir=point(build["exitDir"]);
  else if(!fresh&&build.contains("entrance")){
    P recordedEntrance=point(build["entrance"]);
    const int dx=recordedEntrance[0]-center[0],dz=recordedEntrance[2]-center[2];
    if(dx&& !dz)exitDir={dx>0?1:-1,0,0};
    else if(dz&& !dx)exitDir={0,0,dz>0?1:-1};
    else exitDir=direction(p);
  }else exitDir=direction(p);
  if(fresh||(!build.contains("exitDir")&&!build.contains("entrance"))){
    bool found=false;
    for(auto heading:dirs){
      const int span=heading[0]?halfW:halfD;
      bool walkable=true;
      for(int i=0;i<=span+1;i++)if(!stand(add(center,{heading[0]*i,0,heading[2]*i}))){walkable=false;break;}
      if(walkable){exitDir=heading;found=true;break;}
    }
    if(fresh&&!found)throw Failure("base_exit_unavailable","此处没有连续可走的门口和室外落脚点",{{"center",jp(center)}});
  }
  const int exitSpan=exitDir[0]?halfW:halfD;
  P doorway=add(center,{exitDir[0]*exitSpan,0,exitDir[2]*exitSpan}),outside=add(doorway,exitDir);
  auto doorRoute=[&](P q){if(q[1]!=center[1]&&q[1]!=center[1]+1)return false;for(int i=1;i<=exitSpan+1;i++)if(q[0]==center[0]+exitDir[0]*i&&q[2]==center[2]+exitDir[2]*i)return true;return false;};
  auto isEdge=[&](int x,int z){return std::abs(x)==halfW||std::abs(z)==halfD;};
  auto windowOpening=[&](int x,int y,int z){return style=="cottage"&&y==2&&((std::abs(x)==halfW&&z==0)||(std::abs(z)==halfD&&x==0));};
  if(fresh){
    std::vector<P> footprint;
    for(int x=-halfW;x<=halfW;x++)for(int z=-halfD;z<=halfD;z++)for(int y=0;y<=wallHeight+1;y++)footprint.push_back(cell(x,y,z));
    observe(footprint,true);
    int need=0;
    for(int x=-halfW;x<=halfW;x++)for(int z=-halfD;z<=halfD;z++){
      const auto floor=block(cell(x,0,z));
      if(air(floor))need++;
      else if(!support(floor))throw Failure("unsafe_workarea","建筑地板含液体、非实体或未知方块",{{"pos",jp(cell(x,0,z))}});
      for(int y=1;y<=wallHeight;y++){
        const P q=cell(x,y,z);
        const auto existing=block(q);
        if(!passable(existing)&&(!terrain(existing)||important(existing)||protectedAt(q)||ends(name(existing),"_ore")||!existing.value("diggable",true))){
          throw Failure("unsafe_workarea","建筑范围含不可清理方块",{{"pos",jp(q)},{"block",existing}});
        }
        if(y==wallHeight||(isEdge(x,z)&&!doorRoute(q)&&!windowOpening(x,y,z)))need++;
      }
      if(style=="cottage"&&z==0&&air(block(cell(x,wallHeight+1,z))))need++;
    }
    const int available=count(inventory(),material);
    if(available<need)return {{"warning",true},{"code","base_materials_missing"},{"message","建筑材料不足，尚未动工"},{"material",material},{"need",need},{"available",available}};
    build={{"name",label},{"dimension",dimension},{"center",jp(center)},{"floorY",floorY},{"width",width},{"depth",depth},{"wallHeight",wallHeight},{"material",material},{"style",style},{"phase","clear"},{"complete",false}};
  }
  build["exitDir"]=jp(exitDir);save();
  if(!fresh&&point(status()["pos"])!=center&&build.value("phase",std::string())!="exit")navigate(center,false);
  // First make the full construction volume safe to occupy. Existing
  // terrain is removed one cell at a time; important blocks are rejected by
  // Engine::dig instead of being silently overwritten.
  if(build.value("phase",std::string("clear"))=="clear"){
    for(int y=1;y<=wallHeight;y++)for(int x=-halfW;x<=halfW;x++)for(int z=-halfD;z<=halfD;z++){
      P q=cell(x,y,z);if(q==center||q==add(center,{0,1,0}))continue;auto b=block(q,true);
      if(!air(b)){if(important(b))throw Failure("unsafe_workarea","清理范围含重要设施",{{"pos",jp(q)}});tool(false,name(b));dig(q,false,false,false);}
    }
    build["phase"]="floor";save();progress("build_base",{{"stage","clear"},{"width",width},{"depth",depth}});
  }
  // Keep a two-block doorway and one verified exterior landing. This also
  // repairs an interrupted old shell whose wall stage sealed its entrance.
  for(P floor:{add(doorway,{0,-1,0}),add(outside,{0,-1,0})})if(!support(block(floor,true))){if(!air(block(floor)))throw Failure("unsafe_navigation","基地门外落脚处有液体或非实体障碍");place(floor,material);}
  const std::array<P,4> exitCells={doorway,add(doorway,{0,1,0}),outside,add(outside,{0,1,0})};
  for(P q:exitCells)if(!air(block(q,true))){
    tool(false,name(block(q)));
    // Only the exact doorway of this recorded shell can be repaired through
    // workarea protection. No model parameter can enable general base mining.
    doorwayRepairs.insert(q);
    try{dig(q,true,false,false);}catch(...){doorwayRepairs.erase(q);throw;}doorwayRepairs.erase(q);
  }
  build["entrance"]=jp(doorway);build["exit"]=jp(outside);save();
  if(build.value("phase",std::string())=="floor"){
    for(int x=-halfW;x<=halfW;x++)for(int z=-halfD;z<=halfD;z++){P q=cell(x,0,z);if(air(block(q,true)))place(q,material);}
    build["phase"]="walls";save();progress("build_base",{{"stage","floor"},{"width",width},{"depth",depth}});
  }
  if(build.value("phase",std::string())=="walls"){
    for(int y=1;y<=wallHeight;y++)for(int x=-halfW;x<=halfW;x++)for(int z=-halfD;z<=halfD;z++)if(isEdge(x,z)){P q=cell(x,y,z);if(!doorRoute(q)&&!windowOpening(x,y,z)&&air(block(q,true)))place(q,material);}
    build["phase"]="roof";save();progress("build_base",{{"stage","walls"},{"width",width},{"depth",depth}});
  }
  if(build.value("phase",std::string())=="roof"){
    // Build the roof from the outer ring toward the centre so each placement
    // has a confirmed adjacent support block.
    for(int ring=0;ring<=std::max(halfW,halfD);ring++)for(int x=-halfW;x<=halfW;x++)for(int z=-halfD;z<=halfD;z++)if(std::max(std::abs(x),std::abs(z))==std::max(halfW,halfD)-ring){P q=cell(x,wallHeight,z);if(air(block(q,true)))place(q,material);}
    if(style=="cottage"){
      for(int x=-halfW;x<=halfW;x++){P q=cell(x,wallHeight+1,0);if(air(block(q,true)))place(q,material);}
      std::string glass=count(inventory(),"glass_pane")>0?"glass_pane":count(inventory(),"glass")>0?"glass":"";
      if(!glass.empty())for(P q:{cell(-halfW,2,0),cell(halfW,2,0),cell(0,2,-halfD),cell(0,2,halfD)})if(!doorRoute(q)&&air(block(q,true))&&count(inventory(),glass)>0)place(q,glass);
    }
    build["phase"]="facilities";save();progress("build_base",{{"stage","roof"},{"width",width},{"depth",depth}});
  }
  if(build.value("phase",std::string())=="facilities"){
    std::vector<P> spots;for(int z=-halfD+1;z<=halfD-1;z++)for(int x=-halfW+1;x<=halfW-1;x++)spots.push_back(cell(x,1,z));
    for(std::string kind:{"crafting_table","furnace","chest"}){
      const auto facilityKey=std::string("facility_")+kind;
      bool present=build.contains(facilityKey)&&name(block(point(build[facilityKey]),true))==kind;
      for(auto& a:state["workareas"]){
        const auto recorded=a.value("facilities",J::object());
        if(a.value("dimension",std::string())==dimension&&a.value("name",std::string())==label&&recorded.contains(kind)&&name(block(point(recorded[kind]),true))==kind){
          present=true;build[facilityKey]=recorded[kind];break;
        }
      }
      if(present)continue;if(count(inventory(),kind)<1)craft(kind,1);
      bool placed=false;P placedPos{};
      for(P q:spots){
        if(q==center||doorRoute(q)||!air(block(q,true)))continue;
        try{navigate(center,false);place(q,kind);placed=true;placedPos=q;break;}
        catch(const Failure& e){if(!buildObstruction(e))throw;}
      }
      if(!placed)return {{"warning",true},{"code","base_incomplete"},{"message","基地外壳已完成，但设施暂时无法放置；保留现场后继续"},{"facility",kind}};
      build["facility_"+kind]=jp(placedPos);save();
    }
    P lo{center[0]-halfW,floorY,center[2]-halfD},hi{center[0]+halfW,floorY+wallHeight,center[2]+halfD};
    J area={{"name",label},{"dimension",dimension},{"min",jp(lo)},{"max",jp(hi)},{"facilities",J::object()},{"entrance",jp(doorway)},{"exit",jp(outside)},{"createdAt",wallms()}};
    for(auto kind:{"crafting_table","furnace","chest"})if(build.contains(std::string("facility_")+kind))area["facilities"][kind]=build[std::string("facility_")+kind];
    bool updated=false;for(auto& old:state["workareas"])if(old.value("name",std::string())==label&&old.value("dimension",std::string())==dimension){old=area;updated=true;break;}if(!updated)state["workareas"].push_back(area);build["phase"]="exit";build["complete"]=false;save();anchor({{"name",label},{"pos",jp(center)}});
  }
  if(point(status()["pos"])!=outside){
    navigate(center,false);
    for(int step=1;step<=exitSpan+1;step++){
      const P q=add(center,{exitDir[0]*step,0,exitDir[2]*step});
      if(!stand(q))throw Failure("base_exit_unavailable","建筑出口没有连续的安全落脚点",{{"pos",jp(q)}});
    }
    rawMove(doorway);
    rawMove(outside);
  }
  build["phase"]="complete";build["complete"]=true;save();
  for(const auto& area:state["workareas"])if(area.value("name",std::string())==label&&area.value("dimension",std::string())==dimension)return area;
  throw Failure("base_incomplete","缺少当前建筑的工作区记录",{{"name",label}});
}
}
