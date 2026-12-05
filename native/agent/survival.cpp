#include "engine.hpp"
namespace mc {
J Engine::survive(const J& p){
  const bool wasRescue=rescue;struct Restore{bool& ref;bool value;~Restore(){ref=value;}} restore{rescue,wasRescue};rescue=true;auto s=status(false);std::string kind=p.value("kind",std::string());auto inv=inventory();bool shield=count(inv,"shield")>0;
  const bool lowHealth=kind=="low_health";
  const double observedPeak=p.value("pressure",J::object()).value("peakHealth",20.0);
  const auto recoveryHealth=[&](const J& current){
    return std::max(10.0,0.4*std::max(observedPeak,current.value("max_health",20.0)));
  };
  const bool protect=lowHealth||std::set<std::string>{"surrounded","damage_pressure","armor_risk","ranged_pressure","creeper","ineffective_combat","blocked_threat"}.count(kind);
  if(protect){
    const auto sealedAt=[&](P feet){for(P dir:dirs){P wall=add(feet,dir);for(int y=0;y<=2;y++)if(!support(block(add(wall,{0,y,0}),true)))return false;}return support(block(add(feet,{0,2,0}),true));};
    if(shield)equip("shield","off-hand");
    auto& protection=state["combat"]["protection"];if(!protection.is_object()||!protection.value("active",false)||protection.value("dimension",dimension)!=dimension)protection={{"active",true},{"origin",s["pos"]},{"at",wallms()},{"dimension",dimension},{"blocks",J::array()}};protection["kind"]=kind;save();
    std::set<std::pair<P,P>> blocked;std::vector<P> shelter;for(auto q:protection.value("blocks",J::array()))shelter.push_back(point(q));bool holding=false;int moves=0;std::string lastGeometry;
    std::set<P> rejectedShelter;
    const auto sealPocket=[&](P feet,bool fullHeight){
      if(!stand(feet))return false;
      std::vector<P> walls;
      for(P d:dirs)for(int y=0;y<=(fullHeight?2:1);y++)walls.push_back(add(add(feet,d),{0,y,0}));
      walls.push_back(add(feet,{0,2,0}));
      std::vector<P> probes=walls;
      const std::array<P,6> faces={dirs[0],dirs[1],dirs[2],dirs[3],P{0,-1,0},P{0,1,0}};
      for(P d:dirs)probes.push_back(add(add(feet,d),{0,-1,0}));
      const auto cells=probes;
      for(P q:cells)for(P face:faces)probes.push_back(add(q,face));
      observe(probes,true);

      std::vector<P> pending, plan;
      std::set<P> placedInPlan;
      const auto hasFace=[&](P q){
        return std::any_of(faces.begin(),faces.end(),[&](P face){
          const P neighbor=add(q,face);
          return placedInPlan.count(neighbor)||support(block(neighbor));
        });
      };
      for(P q:walls){
        if(support(block(q)))continue;
        if(!air(block(q))||protectedAt(q)||rejectedShelter.count(q))return false;
        pending.push_back(q);
      }
      // At a cliff the wall at foot level may have no face to attach to.
      // Anchor it one block lower to the side of our existing floor.
      for(P d:dirs){
        const P wall=add(feet,d);
        if(std::find(pending.begin(),pending.end(),wall)==pending.end()||hasFace(wall))continue;
        const P foundation=add(wall,{0,-1,0});
        if(air(block(foundation))&&!protectedAt(foundation)&&!rejectedShelter.count(foundation)&&hasFace(foundation)){
          plan.push_back(foundation);placedInPlan.insert(foundation);
        }
      }
      while(!pending.empty()){
        auto next=std::find_if(pending.begin(),pending.end(),hasFace);
        if(next==pending.end())return false;
        plan.push_back(*next);placedInPlan.insert(*next);pending.erase(next);
      }
      int materials=0;
      for(auto item:{"cobblestone","cobbled_deepslate","dirt","netherrack"})materials+=count(inv,item);
      if(plan.empty()||materials<int(plan.size()))return false;
      for(P q:plan){
        if(point(status(false)["pos"])!=feet)return false;
        try{place(q,filler());}
        catch(const Failure& e){
          if(e.code=="dead"||e.code=="cancelled"||e.code=="interrupted")throw;
          rejectedShelter.insert(q);
          progress("shelter_place_failed",{{"pos",jp(q)},{"code",e.code}});return false;
        }
        shelter.push_back(q);
        protection["blocks"].push_back(jp(q));save();
        if(q[1]<feet[1])progress("shelter_foundation",{{"pos",jp(q)},{"wall",jp(add(q,{0,1,0}))}});
      }
      return true;
    };
    double lastRecoveryHealth=-1;
    int lastRecoveryFood=-1;
    long long lastHealingAt=0;
    const long long protectionStarted=clockms();
    int defenseTarget=-1;
    while(true){
      s=status(false);if(s.value("in_water",false)||s.value("submerged",false)){reachShore();continue;}if(s.value("in_lava",false))return survive({{"kind","lava"},{"combatAttempted",true}});
      inv=inventory();shield=count(inv,"shield")>0;if(shield)equip("shield","off-hand");
      if(lowHealth&&s.value("health",20.0)>5.0&&s.value("health",20.0)<recoveryHealth(s)&&s.value("food",20)<18&&clockms()-protectionStarted>=12000){
        state["combat"]["healingDeferred"]={{"health",s.value("health",20.0)},{"food",s.value("food",20)},{"dimension",dimension}};
        protection["active"]=false;protection["lastPos"]=s["pos"];save();
        if(shield)api("posture",{{"shield",true}});else api("posture",J::object());
        progress("regeneration_unavailable",{{"kind",kind},{"health",s.value("health",20.0)},{"food",s.value("food",20)},{"threats","still_nearby"},{"elapsedMs",clockms()-protectionStarted},{"message","短时保护未能脱离威胁且没有可用食物，不再等待回血；交还原任务继续移动"}});
        return {{"protected",false},{"stopReason","regeneration_unavailable"},{"kind",kind},{"moves",moves},{"health",s.value("health",20.0)},{"food",s.value("food",20)}};
      }
      auto entities=api("getEntities",{{"radius",16},{"types",J::array({"hostile"})}}).value("entities",J::array());J threats=J::array();double nearest=999;J closest;
      // Occlusion after sealing a pocket is not evidence that enemies left.
      for(auto e:entities){if(!e.contains("pos")||e.value("id",-1)<0||(e.contains("health")&&e["health"].is_number()&&e["health"]<=0))continue;auto n=name(e);bool neutral=std::set<std::string>{"enderman","zombified_piglin","piglin","wolf","bee","polar_bear","iron_golem","llama","trader_llama"}.count(n)||(n=="spider"&&s.value("is_day",false));if(neutral&&!e.value("aggressive",false)&&!e.value("angry",false)&&!e.value("confirmed_attacker",false)&&e.value("id",-2)!=p.value("entity_id",-1))continue;double d=0;for(int i=0;i<3;i++)d+=std::pow(e["pos"][i].get<double>()-s["pos"][i].get<double>(),2);d=std::sqrt(d);double safe=std::set<std::string>{"skeleton","stray","bogged","pillager","witch","blaze","ghast"}.count(n)?14:(lowHealth?10:8);if(d<safe){threats.push_back(e);if(d<nearest||(d==nearest&&e.value("id",-1)<closest.value("id",-1))){nearest=d;closest=e;}}}
      if(threats.empty()){
        bool deferHealing=false;
        if(lowHealth&&s.value("health",20.0)<recoveryHealth(s)){
          if(s.value("food",20)<18)maintain({{"emergencyFood",true}});
          s=status(false);
          const double health=s.value("health",20.0);
          const int food=s.value("food",20);
          if(health>lastRecoveryHealth||lastHealingAt==0)lastHealingAt=clockms();
          deferHealing=health<recoveryHealth(s)&&(food<18||clockms()-lastHealingAt>=12000);
          if(health<recoveryHealth(s)&&!deferHealing){
            if(health!=lastRecoveryHealth||food!=lastRecoveryFood){
              progress("protection_hold",{{"kind",kind},{"pos",s["pos"]},{"health",health},{"food",food},{"message","低血保护中，等待生命恢复"}});
              lastRecoveryHealth=health;lastRecoveryFood=food;
            }
            std::this_thread::sleep_for(std::chrono::seconds(2));
            continue;
          }
        }
        // Reopen only blocks placed by this protection task, after enemies left.
        P at=point(s["pos"]);auto doorway=std::find_if(shelter.begin(),shelter.end(),[&](P q){return q[1]==at[1]&&std::abs(q[0]-at[0])+std::abs(q[2]-at[2])==1;});
        if(doorway!=shelter.end()){P low=*doorway;for(P q:shelter)if(q==low||q==add(low,{0,1,0})){auto b=block(q,true);if(!air(b)){tool(false,name(b));dig(q,true,false,false);}}}
        const std::string reason=deferHealing?"regeneration_unavailable":"protection_safe";
        const double health=s.value("health",20.0);
        if(deferHealing)state["combat"]["healingDeferred"]={{"health",health},{"food",s.value("food",20)},{"dimension",dimension}};
        else if(lowHealth)state["combat"].erase("healingDeferred");
        protection["active"]=false;
        protection["lastPos"]=s["pos"];
        if(!deferHealing)protection["safeAt"]=wallms();
        save();api("posture",J::object());
        progress(reason,{{"kind",kind},{"moves",moves},{"pos",s["pos"]},{"health",health},{"food",s.value("food",20)}});
        return {{"protected",!deferHealing},{"stopReason",reason},{"kind",kind},{"moves",moves},{"health",health}};
      }
      lastHealingAt=0;
      if(clockms()-protectionStarted>=15000){
        if(shield)api("posture",{{"shield",true}});
        protection["lastPos"]=s["pos"];save();
        progress("protection_unresolved",{{"kind",kind},{"pos",s["pos"]},{"threats",threats.size()},{"moves",moves},{"shield",shield},{"message","连续防守未解除危险，保留防护和任务暂停"}});
        return {{"protected",false},{"stopReason","protection_unresolved"},{"kind",kind},{"moves",moves},{"pos",s["pos"]},{"threats",threats.size()}};
      }
      if(shield){
        J creeper;
        double closestCreeper=4.5;
        for(const auto& entity:threats){
          if(name(entity)!="creeper"||!entity.value("visible",true)||!entity.value("line_of_sight",true)||!entity.value("has_line_of_sight",true))continue;
          double squared=0;
          for(int i=0;i<3;i++)squared+=std::pow(entity["pos"][i].get<double>()-s["pos"][i].get<double>(),2);
          const double d=std::sqrt(squared);
          if(d<=closestCreeper){closestCreeper=d;creeper=entity;}
        }
        if(creeper.is_object()){
          // Face the blast without sending movement along an unchecked heading.
          const double dx=creeper["pos"][0].get<double>()-s["pos"][0].get<double>();
          const double dz=creeper["pos"][2].get<double>()-s["pos"][2].get<double>();
          api("look",{{"yaw",std::atan2(-dx,-dz)},{"pitch",0}});
          api("posture",{{"shield",true}});
          if(!holding)progress("protection_hold",{{"kind","creeper"},{"entityId",creeper.value("id",-1)},{"pos",s["pos"]},{"shield",true}});
          holding=true;
          std::this_thread::sleep_for(std::chrono::milliseconds(150));
          continue;
        }
      }
      if(shield)api("posture",{{"shield",true}});
      const double ex=closest["pos"][0].get<double>()-s["pos"][0].get<double>(),ez=closest["pos"][2].get<double>()-s["pos"][2].get<double>();api("look",{{"yaw",std::atan2(-ex,-ez)},{"pitch",0}});
      P feet=point(s["pos"]);std::string geometry=jp(feet).dump()+threats.dump();if(geometry!=lastGeometry){blocked.clear();lastGeometry=geometry;}
      if(feet!=point(protection.value("lastShelterAttempt",jp(feet))))rejectedShelter.clear();
      protection["lastShelterAttempt"]=jp(feet);
      const bool sealed=sealedAt(feet);
      if(lowHealth&&sealed&&s.value("health",20.0)>=14) {int dx=closest["pos"][0].get<double>()-s["pos"][0].get<double>(),dz=closest["pos"][2].get<double>()-s["pos"][2].get<double>();P exitDir=std::abs(dx)>std::abs(dz)?P{dx>0?-1:1,0,0}:P{0,0,dz>0?-1:1};P doorway=add(feet,exitDir);for(P q:{doorway,add(doorway,{0,1,0})})if(!air(block(q,true)))dig(q,true,false,false);protection["active"]=false;protection["safeAt"]=wallms();protection["lastPos"]=s["pos"];save();api("posture",J::object());progress("low_health_recovered",{{"health",s.value("health",0.0)},{"pos",s["pos"]}});return {{"protected",true},{"stopReason","health_recovered"},{"kind",kind},{"health",s.value("health",0.0)},{"moves",moves}};}
      struct Exit {P p;double score;};std::vector<Exit> exits;
      if(lowHealth&&s.value("health",20.0)<14&&!sealed&&sealPocket(feet,true))continue;
      for(int distanceLimit:{8,3,1})for(int dx:{-1,0,1})for(int dz:{-1,0,1})if(dx||dz)for(int dy:{0,1,-1}){
        if(distanceLimit==1&&dx&&dz)continue;
        int length=distanceLimit==8&&dx&&dz?5:distanceLimit;
        P q=add(feet,{dx*length,dy,dz*length});if(blocked.count({feet,q}))continue;
        double minimum=999,total=0;bool crosses=false;double vx=q[0]-feet[0],vz=q[2]-feet[2],v2=vx*vx+vz*vz;
        for(auto e:threats){auto ep=point(e["pos"]);double d=distance(q,ep);minimum=std::min(minimum,d);total+=d;double t=((ep[0]-feet[0])*vx+(ep[2]-feet[2])*vz)/v2;if(t>.15&&t<1&&std::hypot(ep[0]-feet[0]-vx*t,ep[2]-feet[2]-vz*t)<1.5)crosses=true;}
        if(!crosses&&minimum>nearest+(distanceLimit==1?.35:1.0))exits.push_back({q,minimum+.08*total-.8*std::abs(dy)});
      }
      std::stable_sort(exits.begin(),exits.end(),[](const Exit&a,const Exit&b){return a.score>b.score;});bool moved=false;
      for(const auto& exit:exits){
        P q=exit.p;std::vector<P> route,cells;int steps=std::max(std::abs(q[0]-feet[0]),std::abs(q[2]-feet[2]));
        P previousCell=feet;for(int i=1;i<=steps;i++){P cell;for(int axis=0;axis<3;axis++)cell[axis]=int(std::lround(feet[axis]+double(q[axis]-feet[axis])*i/steps));route.push_back(cell);if(cell[0]!=previousCell[0]&&cell[2]!=previousCell[2]){route.push_back({cell[0],cell[1],previousCell[2]});route.push_back({previousCell[0],cell[1],cell[2]});}previousCell=cell;}
        for(P cell:route){cells.push_back(add(cell,{0,-1,0}));cells.push_back(cell);cells.push_back(add(cell,{0,1,0}));}observe(cells,true);bool safe=true;for(P cell:route)if(!stand(cell))safe=false;
        if(q[1]>feet[1]&&!passable(block(add(feet,{0,2,0}),true)))safe=false;
        if(!safe){blocked.insert({feet,q});continue;}
        // This is a verified dry escape corridor. Sprint away instead of
        // standing in attack cooldowns or asking the model for each step.
        const double dx=q[0]-s["pos"][0].get<double>()+.5,dz=q[2]-s["pos"][2].get<double>()+.5;
        api("posture",J::object());
        try{api("control",{{"forward",true},{"sprint",true},{"jump",q[1]>feet[1]},{"yaw",std::atan2(-dx,-dz)},{"ms",std::clamp(int(std::hypot(dx,dz)/7.0*1000),140,1800)},{"stop_on",J::array({"death"})}});}catch(const Failure&e){if(e.code=="dead"||e.code=="cancelled")throw;blocked.insert({feet,q});}
        s=status(false);if(shield)api("posture",{{"shield",true}});if(point(s["pos"])!=feet){moves++;moved=true;holding=false;protection["lastPos"]=s["pos"];save();progress("protection_retreat",{{"kind",kind},{"moves",moves},{"pos",s["pos"]},{"threats",threats.size()}});break;}blocked.insert({feet,q});
      }
      if(moved)continue;
      if(closest.is_object()){
        J target=closest;
        if(s.value("health",20.0)>5.0){
          for(const auto& e:threats)if(e.value("id",-1)==defenseTarget){target=e;break;}
          defenseTarget=target.at("id").get<int>();
        }else defenseTarget=-1;
        const double dx=target["pos"][0].get<double>()-s["pos"][0].get<double>();
        const double dz=target["pos"][2].get<double>()-s["pos"][2].get<double>();
        const double d=std::hypot(dx,dz);
        const double yaw=std::atan2(-dx,-dz);
        if(s.value("health",20.0)<=5.0){
          const double awayYaw=std::atan2(dx,dz);
          api("posture",J::object());
          api("control",{{"forward",true},{"sprint",true},{"jump",true},{"yaw",awayYaw},{"ms",180},{"stop_on",J::array({"death"})}});
        }else{
          const std::string targetName=name(target);
          const bool creeper=targetName=="creeper";
          const bool ranged=std::set<std::string>{"skeleton","stray","bogged","pillager","illusioner","witch","blaze","ghast"}.count(targetName);
          const bool tooClose=d<2.65;
          const bool tooFar=!ranged&&!creeper&&d>3.0;
          bool stepSafe=false;
          if((tooClose||tooFar)&&d>.01&&s.value("on_ground",false)){
            const double travel=std::min(.32,std::abs(d-(tooClose?2.85:2.9)));
            const double sign=tooClose?-1.0:1.0;
            const P feet=point(s["pos"]);std::vector<P> route;P previous=feet;
            const int steps=std::max(1,int(std::ceil(travel/.10)));
            for(int i=1;i<=steps;i++){
              P cell;const double t=travel*i/steps;
              cell[0]=int(std::floor(s["pos"][0].get<double>()+sign*dx/d*t));cell[1]=feet[1];
              cell[2]=int(std::floor(s["pos"][2].get<double>()+sign*dz/d*t));
              route.push_back(cell);
              if(cell[0]!=previous[0]&&cell[2]!=previous[2]){route.push_back({cell[0],cell[1],previous[2]});route.push_back({previous[0],cell[1],cell[2]});}
              previous=cell;
            }
            stepSafe=std::all_of(route.begin(),route.end(),[&](P cell){return stand(cell);});
          }
          const bool retreat=tooClose&&stepSafe;
          const bool approach=tooFar&&stepSafe;
          // Creepers can explode inside sword reach; ranged mobs can attack
          // from afar. Hold a shield against those threats instead of
          // closing the gap. For ordinary melee mobs, only move along a
          // freshly verified short step and stay near the edge of sword range.
          if((creeper||ranged||tooClose)&&shield)api("posture",{{"shield",true}});
          else api("posture",J::object());
          const bool swing=!creeper;
          J control={{"forward",approach},{"back",retreat},{"sprint",false},{"yaw",yaw},{"ms",100},{"stop_on",J::array({"death"})}};
          if(swing){control["hit"]=true;control["pitch"]=aimAtBody(s,target)["pitch"];}
          api("control",control);
        }
        s=status(false);
        if(s.value("health",20.0)<=5.0&&s.value("on_ground",false))api("posture",{{"shield",shield}});
        progress(s.value("health",20.0)<=5.0?"protection_flee_no_route":"protection_fight_no_route",{{"kind",kind},{"entityId",target.value("id",-1)},{"distance",d},{"health",s.value("health",0.0)}});
        holding=false;
        std::this_thread::sleep_for(std::chrono::milliseconds(150));
        continue;
      }
      // An enclosed pocket can be sealed without leaving the current cell.
      // Never excavate a shelter while being surrounded or consume valuables.
      sealPocket(feet,false);
      if(!holding){progress("protection_hold",{{"kind",kind},{"pos",s["pos"]},{"threats",threats.size()},{"shield",shield},{"shelterBlocks",shelter.size()},{"message","无已验证安全退路，保持防护并等待空间变化；不恢复原任务"}});holding=true;}
      if(s.value("food",20)<18)maintain(J::object());std::this_thread::sleep_for(std::chrono::milliseconds(500));
    }
  }
  // Only spend time attacking a single manageable threat. In a swarm,
  // against a creeper, or at low health, attacking in place gives hostiles
  // repeated free hits. Retreat or seal a shelter first.
  if(!p.value("combatAttempted",false)&&kind=="combat"&&p.contains("entity_id")&&s.value("health",20.0)>=10){auto attempt=combat({{"entity_id",p["entity_id"]}});s=status(false);if(s.value("health",20.0)>=10)return attempt;}
  if(s.value("submerged",false)||s.value("in_water",false)){auto result=reachShore();return {{"survival",result},{"health",status(false).value("health",20.0)}};}
  if(s.value("in_water",false)||s.value("in_lava",false))api("posture",{{"jump",true},{"shield",false}});else if(shield)api("posture",{{"shield",true}});
  if(kind=="fall"||kind=="fire"){P feet=point(s["pos"]);if(count(inv,"water_bucket")&&dimension.find("nether")==std::string::npos){equip("water_bucket");P below=add(feet,{0,-1,0});if(support(block(below,true)))api("interact",{{"pos",jp(below)}});}}
  if(s.value("in_lava",false)||s.value("submerged",false)||s.value("on_fire",false)||s.value("health",20.0)<10){
    P feet=point(s["pos"]);std::vector<P> escapes;for(int r:{8,5,2})for(int dy:{0,1})for(auto v:dirs)escapes.push_back(add(feet,{v[0]*r,dy,v[2]*r}));bool escaped=false;
    for(P q:escapes){if(!stand(q))continue;bool lavaNear=false;for(auto v:dirs)if(name(block(add(q,v)))=="lava")lavaNear=true;if(lavaNear)continue;try{navigate(q);escaped=true;break;}catch(const Failure&e){if(e.code!="path_not_found"&&e.code!="navigation_failed")throw;}}
    if(!escaped&&s.value("in_lava",false))throw Failure("no_safe_escape","周围没有可验证的脱险落脚点");
  }
  auto result=maintain({{"eat",true}});s=status(false);
  if(s.value("health",20.0)<10&&s.value("food",20)>=18&&!protectedAt(point(s["pos"]))){
    auto material=filler();if(count(inventory(),material)<9)throw Failure("missing_item","低血避难需要至少9块可用方块，避免只封一半");
    P feet=point(s["pos"]);std::vector<P> opening;std::vector<P> wallDirs;
    auto nearby=api("getEntities",{{"radius",8},{"types",J::array({"hostile"})}});J enemy=nearby.value("entities",J::array()).empty()?J():nearby["entities"][0];
    P exitDir={0,0,1};if(!enemy.is_null()&&enemy.contains("pos")){P ep=point(enemy["pos"]);int dx=ep[0]-feet[0],dz=ep[2]-feet[2];exitDir=std::abs(dx)>std::abs(dz)?P{dx>0?-1:1,0,0}:P{0,0,dz>0?-1:1};}
    for(auto v:dirs)if(v!=exitDir)wallDirs.push_back(v);
    if(wallDirs.size()!=3)wallDirs={dirs[0],dirs[1],dirs[2]};
    for(auto v:wallDirs){P low=add(feet,v),high=add(low,{0,1,0});if(!air(block(low,true))||!air(block(high,true)))throw Failure("no_shelter_space","周围不具备封闭掩体空间");if(protectedAt(low)||protectedAt(high))throw Failure("protected_workarea","不在禁止施工的工作区搭建应急掩体");}
    P roof=add(feet,{0,2,0});if(!air(block(roof,true))||protectedAt(roof))throw Failure("no_shelter_space","头顶没有安全的掩体空间");
    for(auto v:wallDirs){P low=add(feet,v);place(low,material);place(add(low,{0,1,0}),material);}
    place(roof,material);api("posture",{{"shield",shield}});progress("shelter",{{"phase","regenerate"},{"health",s.value("health",0.0)},{"food",s.value("food",0)}});
    while((s=status(false)).value("health",20.0)<14){if(s.value("food",0)<10)throw Failure("no_food","掩体内饥饿值不足，停止等待并交还 Tac");std::this_thread::sleep_for(std::chrono::seconds(4));progress("shelter",{{"phase","regenerate"},{"health",s.value("health",0.0)},{"food",s.value("food",0)}});}
    P reopen=add(feet,exitDir);if(!air(block(reopen,true)))dig(reopen,true);api("posture",J::object());
  }
  api("posture",J::object());return {{"survival",result},{"health",status(false).value("health",20.0)}};
}
J Engine::maintain(const J& p){
  const bool wasRescue=rescue;struct Restore{bool& ref;bool value;~Restore(){ref=value;}} restore{rescue,wasRescue};rescue=true;auto s=status(false);auto inv=inventory();int eaten=0;
  // Recovered/spare armor sitting in a full inventory provides no defense.
  // Fill confirmed empty slots with the best available piece; never replace
  // worn equipment (especially enchanted gear) as routine bag maintenance.
  if(inv.contains("armor")&&inv["armor"].is_object())for(auto [part,slot]:std::vector<std::pair<std::string,std::string>>{{"helmet","head"},{"chestplate","chest"},{"leggings","legs"},{"boots","feet"}}){
    if(!inv["armor"].contains(slot)||!inv["armor"][slot].is_null())continue;
    for(auto tier:{"netherite","diamond","iron","copper","chainmail","golden","leather"}){std::string item=std::string(tier)+"_"+part;if(count(inv,item)>0){equip(item,slot=="chest"?"torso":slot);inv=inventory();progress("armor_slot_filled",{{"item",item},{"slot",slot}});break;}}
  }
  // Some third-party servers acknowledge /use_item but never finish the
  // held-item animation.  A failed food call must not abort a long native
  // task and trigger Distribution to replay the same work every few seconds.
  // Keep a short persisted cooldown so the next resumed script can continue
  // moving/collecting while the server settles, then retry once naturally.
  const long long now=wallms();
  const long long foodCooldown=state.value("foodUseCooldownUntil",0LL);
  std::vector<std::string> foods={"cooked_beef","cooked_porkchop","cooked_mutton","cooked_chicken","cooked_salmon","cooked_cod","bread","baked_potato","apple","carrot"};
  if(p.value("emergencyFood",false))foods.push_back("rotten_flesh");
  if(now>=foodCooldown) for(const auto& food:foods)while(s.value("food",20)<18&&count(inv,food)>0){
    int before=s.value("food",20);
    const bool restoreShield=s.value("blocking",false);
    try {
      if(restoreShield)api("posture",{{"shield",false}});
      api("useItem",{{"item",food}});eaten++;s=status(false);
      if(s.value("food",20)<=before) throw Failure("no_progress","食用后饥饿值未变化");
      inv=inventory();
      if(restoreShield)api("posture",{{"shield",true}});
    } catch(const Failure& e) {
      if(restoreShield)try{api("posture",{{"shield",true}});}catch(...){}
      if(e.code!="timeout"&&e.code!="no_progress"&&e.code!="busy"&&e.code!="not_hungry") throw;
      state["foodUseCooldownUntil"]=wallms()+30000;save();
      progress("food_use_deferred",{{"item",food},{"code",e.code},{"message",e.what()},{"food",s.value("food",20)}, {"cooldownMs",30000}});
      break;
    } catch(...) {
      if(restoreShield)try{api("posture",{{"shield",true}});}catch(...){}
      throw;
    }
  }
  if(p.contains("home"))route({{"to",p["home"]}});
  // Durable native objectives can continue through a whole series of jobs
  // without asking an LLM to repeat per-block or per-recipe decisions.
  if(p.contains("jobs"))return run("workflow",{{"jobs",p["jobs"]}});
  return {{"eaten",eaten},{"health",s.value("health",20.0)},{"food",s.value("food",20)}};
}
J Engine::recover(const J& p){
  auto s=status();
  const auto death=p.value("death",state.value("death",J()));
  if(!death.is_object()||!death.contains("pos"))return {{"recovered",false},{"reason","no_death_position"}};
  if(death.value("dimension",dimension)!=dimension)throw Failure("dimension_mismatch","死亡地点跨维度，不自动进门");
  setDeath(death);
  const P target=point(death.value("dropped_items_at",death["pos"]));
  const auto walkFailure=[](const Failure& e){
    static const std::set<std::string> codes={"path_not_found","navigation_failed","unreachable","no_path","stalled","unsafe_navigation","no_progress","not_loaded","timeout","no_such_entity"};
    return codes.count(e.code)>0;
  };
  const auto tally=[](const J& inv){int total=0;for(const auto& stack:inv.value("items",J::array()))total+=stack.value("count",0);return total;};
  const int before=tally(inventory());
  const auto nearDeath=[&](){return distance(point(status()["pos"]),target)<=3;};
  if(!nearDeath()){
    try {
      api("moveTo",{{"x",target[0]+.5},{"y",target[1]},{"z",target[2]+.5},{"range",2},{"timeout",6000},{"allow_partial",true}});
    } catch(const Failure& e){if(!walkFailure(e))throw;}
  }
  if(!nearDeath())approach(target);
  if(!nearDeath())throw Failure("unreachable","尚未到达死亡点附近",{{"pos",jp(target)}});

  const auto nearbyDrops=[&](){
    auto entities=api("getEntities",{{"radius",12},{"types",J::array({"item"})}}).value("entities",J::array());
    std::vector<J> drops;
    for(auto& entity:entities)if(entity.contains("pos")&&distance(point(entity["pos"]),target)<=8)drops.push_back(entity);
    return drops;
  };
  const auto equipment=[](const J& entity){
    const auto raw=entity.value("item",J());
    const auto n=raw.is_string()?entityItem(raw.get<std::string>()):raw.is_object()?name(raw):std::string();
    return n=="shield"||ends(n,"_pickaxe")||ends(n,"_sword")||ends(n,"_helmet")||ends(n,"_chestplate")||ends(n,"_leggings")||ends(n,"_boots");
  };
  auto drops=nearbyDrops();
  const P origin=point(status()["pos"]);
  std::stable_sort(drops.begin(),drops.end(),[&](const J& a,const J& b){
    if(equipment(a)!=equipment(b))return equipment(a);
    return distance(origin,point(a["pos"]))<distance(origin,point(b["pos"]));
  });
  int visited=0;
  for(const auto& drop:drops){
    const auto current=status();
    const auto threat=current.value("nearest_hostile",J());
    if(threat.is_object()&&threat.value("dist",99.0)<4)
      throw Failure("survival_priority","死亡地点附近仍有怪物，暂停回收");
    const P at=point(drop["pos"]);
    try{
      if(drop.contains("id"))api("moveTo",{{"entity_id",drop["id"]},{"range",.5},{"timeout",1800}});
      else if(stand(at))navigate(at,false);
      else continue;
      ++visited;
    }catch(const Failure& e){if(!walkFailure(e))throw;}
  }
  auto inv=inventory();
  const int gained=std::max(0,tally(inv)-before);
  for(const auto& armor:std::array<std::pair<const char*,const char*>,4>{{{"helmet","head"},{"chestplate","torso"},{"leggings","legs"},{"boots","feet"}}}){
    for(const auto* material:{"netherite","diamond","iron","chainmail","copper","golden","leather"}){
      const std::string item=std::string(material)+"_"+armor.first;
      const auto worn=inv.value("armor",J::object()).value(std::string(armor.second)=="torso"?"chest":armor.second,J());
      if(worn.is_object()&&name(worn)==item)break;
      if(count(inv,item)>0){equip(item,armor.second);break;}
    }
  }
  if(count(inv,"shield"))equip("shield","off-hand");

  const auto remaining=nearbyDrops();
  const bool recovered=gained>0&&remaining.empty();
  if(remaining.empty()){
    state["death"]=nullptr;
    state["lastDeathRecovery"]={{"death",death},{"recovered",recovered},{"gained",gained}};
    save();
  }
  progress("death_loot_checked",{{"pos",jp(target)},{"gained",gained},{"remaining",remaining.size()}});
  return {{"recovered",recovered},{"gained",gained},{"visited",visited},{"remaining",remaining.size()},
    {"reason",recovered?"recovered":remaining.empty()?"no_pickup_confirmed":"drops_still_present"}};
}
}
