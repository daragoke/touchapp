require("dotenv").config();
const express = require("express");
const cors    = require("cors");
const bcrypt  = require("bcryptjs");
const jwt     = require("jsonwebtoken");
const path    = require("path");

const db = require("./db");
const { ROLES, PROMOTION_REQUIREMENTS, getRating, getBonus, computePct, isoWeek } = require("./roles");

const app = express();
app.use(cors());
app.use(express.json());

const JWT_SECRET     = process.env.JWT_SECRET     || "change-this-secret";
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || "admin123";
const PORT           = process.env.PORT           || 4000;

/* ══ HELPERS ══════════════════════════════════════════════ */
const todayStr = () => new Date().toISOString().split("T")[0];
const monthKey = (d=new Date()) => `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,"0")}`;
const sign = p => jwt.sign(p, JWT_SECRET, { expiresIn:"12h" });
const avg = arr => { const v=arr.filter(x=>x!=null&&!isNaN(x)); return v.length?Math.round(v.reduce((a,b)=>a+b,0)/v.length*10)/10:null; };

function weekBounds(yr,wn) {
  const j=new Date(Date.UTC(yr,0,4)), m=new Date(j);
  m.setUTCDate(j.getUTCDate()-((j.getUTCDay()||7)-1));
  const mon=new Date(m); mon.setUTCDate(m.getUTCDate()+(wn-1)*7);
  const sun=new Date(mon); sun.setUTCDate(mon.getUTCDate()+6);
  return { from:mon.toISOString().split("T")[0], to:sun.toISOString().split("T")[0] };
}
function prevWeekStr(w) {
  const [yr,wn]=w.split("-W").map(Number), {from}=weekBounds(yr,wn);
  const d=new Date(from+"T12:00:00Z"); d.setUTCDate(d.getUTCDate()-7);
  return isoWeek(d.toISOString().split("T")[0]);
}
function getMonthEntries(sid,month) {
  return db.prepare(`SELECT * FROM daily_entries WHERE staff_id=? AND date LIKE ? ORDER BY date`).all(sid,`${month}%`);
}
function getWeekEntries(sid,weekStr) {
  const [yr,wn]=weekStr.split("-W").map(Number), {from,to}=weekBounds(yr,wn);
  return db.prepare(`SELECT * FROM daily_entries WHERE staff_id=? AND date>=? AND date<=? ORDER BY date`).all(sid,from,to);
}
function getAllStaffWeekEntries(weekStr) {
  const [yr,wn]=weekStr.split("-W").map(Number), {from,to}=weekBounds(yr,wn);
  return db.prepare(`SELECT de.*,s.name,s.role FROM daily_entries de JOIN staff s ON s.id=de.staff_id WHERE de.date>=? AND de.date<=? ORDER BY de.date,s.name`).all(from,to);
}
function aggregateEntries(entries) {
  if(!entries||!entries.length) return null;
  const tc=entries.reduce((a,e)=>a+e.clients_served,0);
  const tr=entries.reduce((a,e)=>a+e.clients_rebooked,0);
  const tn=entries.reduce((a,e)=>a+e.new_clients,0);
  const tret=entries.reduce((a,e)=>a+e.returning_clients,0);
  const rev=entries.reduce((a,e)=>a+e.revenue,0);
  const retail=entries.reduce((a,e)=>a+e.retail_sales,0);
  const ns=entries.reduce((a,e)=>a+e.no_shows,0);
  const wigs=entries.reduce((a,e)=>a+e.wigs_added,0);
  const ot=entries.reduce((a,e)=>a+e.overtime_minutes,0);
  const comp=entries.reduce((a,e)=>a+e.complaints,0);
  const redos=entries.reduce((a,e)=>a+e.redos,0);
  const photos=entries.reduce((a,e)=>a+e.photos_taken,0);
  const inq=entries.reduce((a,e)=>a+e.inquiries,0);
  const conv=entries.reduce((a,e)=>a+e.inquiries_converted,0);
  const revCnt=entries.reduce((a,e)=>a+e.reviews_received,0);
  const revd=entries.filter(e=>e.reviews_received>0&&e.review_score_avg>0);
  const reviewAvg=revd.length?Math.round(revd.reduce((a,e)=>a+(e.review_score_avg*e.reviews_received),0)/revd.reduce((a,e)=>a+e.reviews_received,0)*10)/10:null;
  return {
    avgScore:avg(entries.map(e=>e.score)), days:entries.length,
    totalRevenue:rev, totalRetail:retail, totalClients:tc, totalNew:tn, totalReturning:tret,
    totalRebooked:tr, totalNoShows:ns, totalWigs:wigs, totalOT:ot, totalComplaints:comp,
    totalRedos:redos, totalPhotos:photos, totalInquiries:inq, totalConverted:conv,
    totalReviews:revCnt, reviewAvg,
    rebookingRate:tc?Math.round(tr/tc*1000)/10:null,
    retentionRate:(tn+tret)?Math.round(tret/(tn+tret)*1000)/10:null,
    avgSpend:tc?Math.round(rev/tc):null,
    noShowRate:(tc+ns)?Math.round(ns/(tc+ns)*1000)/10:null,
    conversionRate:inq?Math.round(conv/inq*1000)/10:null,
  };
}
function checkPromotion(sid,role) {
  const req=PROMOTION_REQUIREMENTS[role]; if(!req) return null;
  const cutoff=new Date(); cutoff.setDate(cutoff.getDate()-(req.weeks+4)*7);
  const entries=db.prepare(`SELECT date,score FROM daily_entries WHERE staff_id=? AND date>=? ORDER BY date`).all(sid,cutoff.toISOString().split("T")[0]);
  if(!entries.length) return null;
  const byWeek={}; entries.forEach(e=>{ const w=isoWeek(e.date); byWeek[w]=byWeek[w]||[]; byWeek[w].push(e.score); });
  const keys=Object.keys(byWeek).sort(); if(keys.length<req.weeks) return null;
  const lastN=keys.slice(-req.weeks), avgs=lastN.map(w=>avg(byWeek[w]));
  if(!avgs.every(a=>a>=req.threshold)) return null;
  return { nextRole:req.nextRole, nextLabel:req.nextLabel, weeksQualified:req.weeks, lowestWeekAvg:Math.min(...avgs), founderRequired:req.founderRequired };
}
function getTargets(sid) {
  return db.prepare("SELECT * FROM staff_targets WHERE staff_id=?").get(sid)||{ staff_id:sid, monthly_revenue_target:0, daily_capacity:8, rebooking_target:70, monthly_salary:0 };
}
function founderMetrics(weekStr) {
  const today=todayStr(), entries=getAllStaffWeekEntries(weekStr);
  const allStaff=db.prepare("SELECT id,name,role FROM staff ORDER BY name").all();
  const targets={}; allStaff.forEach(s=>targets[s.id]=getTargets(s.id));
  const monthlyRevTarget=allStaff.reduce((a,s)=>a+(targets[s.id]?.monthly_revenue_target||0),0);
  const weeklyRevTarget=Math.round(monthlyRevTarget/4.33);
  const agg=aggregateEntries(entries);
  const byStaff={};
  entries.forEach(e=>{ byStaff[e.staff_id]=byStaff[e.staff_id]||{name:e.name,role:e.role,entries:[]}; byStaff[e.staff_id].entries.push(e); });
  const staffMetrics=Object.entries(byStaff).map(([id,d])=>{
    const sa=aggregateEntries(d.entries), tgt=targets[id]||{};
    return { staffId:id, name:d.name, role:d.role, roleLabel:ROLES[d.role]?.label, group:ROLES[d.role]?.group,
      avgScore:sa.avgScore, revenue:sa.totalRevenue, clients:sa.totalClients, rebookingRate:sa.rebookingRate,
      utilisation:tgt.daily_capacity&&sa.days?Math.round(sa.totalClients/(tgt.daily_capacity*sa.days)*100):null };
  });
  const topPerformers=[...staffMetrics].filter(s=>ROLES[s.role]?.group==="Stylist").sort((a,b)=>(b.avgScore||0)-(a.avgScore||0)).slice(0,3);
  const atRisk=staffMetrics.filter(s=>{ const mp=ROLES[s.role]?.minPass; return s.avgScore!=null&&mp&&s.avgScore<mp; });
  const needsConvo=allStaff.map(s=>{
    const thisWk=getWeekEntries(s.id,weekStr), prevWk=getWeekEntries(s.id,prevWeekStr(weekStr));
    const ta=avg(thisWk.map(e=>e.score)), pa=avg(prevWk.map(e=>e.score));
    if(ta==null||pa==null) return null;
    const drop=pa-ta; return drop>=10?{id:s.id,name:s.name,roleLabel:ROLES[s.role]?.label,thisAvg:ta,prevAvg:pa,drop:Math.round(drop)}:null;
  }).filter(Boolean);
  const noShowCost=agg&&agg.avgSpend&&agg.totalNoShows?Math.round(agg.totalNoShows*agg.avgSpend):0;
  return { week:weekStr, agg, weeklyRevTarget, monthlyRevTarget, topPerformers, atRisk, needsConvo, noShowCost, staffMetrics };
}

/* ══ AUTH MIDDLEWARE ══════════════════════════════════════ */
function auth(req,res,next) {
  const h=req.headers.authorization||"", t=h.startsWith("Bearer ")?h.slice(7):null;
  if(!t) return res.status(401).json({error:"Not authenticated"});
  try { req.user=jwt.verify(t,JWT_SECRET); next(); } catch { return res.status(401).json({error:"Invalid or expired session"}); }
}
function adminOnly(req,res,next){ if(req.user.role!=="admin") return res.status(403).json({error:"Admin only"}); next(); }
function founderOnly(req,res,next){ if(req.user.role!=="admin"||req.user.adminRole!=="founder") return res.status(403).json({error:"Founder access required"}); next(); }

/* ══ AUTH ROUTES ══════════════════════════════════════════ */
app.post("/api/auth/admin-login",(req,res)=>{
  const {username="founder",password}=req.body;
  if(!password) return res.status(400).json({error:"Password required"});
  // Check admin_users table first
  const adminUser=db.prepare("SELECT * FROM admin_users WHERE username=?").get(username);
  if(adminUser){
    if(!bcrypt.compareSync(password,adminUser.password_hash)) return res.status(401).json({error:"Incorrect password"});
    return res.json({token:sign({role:"admin",adminRole:adminUser.admin_role,username:adminUser.username}),adminRole:adminUser.admin_role,username:adminUser.username});
  }
  // Fall back to founder env password
  if(username==="founder"&&password===ADMIN_PASSWORD)
    return res.json({token:sign({role:"admin",adminRole:"founder",username:"founder"}),adminRole:"founder",username:"founder"});
  res.status(401).json({error:"Incorrect credentials"});
});

app.post("/api/auth/staff-login",(req,res)=>{
  const {staffId,pin}=req.body;
  const s=db.prepare("SELECT * FROM staff WHERE id=?").get(staffId);
  if(!s) return res.status(401).json({error:"Not found"});
  if(!bcrypt.compareSync(String(pin),s.pin_hash)) return res.status(401).json({error:"Incorrect PIN"});
  res.json({token:sign({role:"staff",staffId:s.id}),staff:{id:s.id,name:s.name,role:s.role}});
});

app.get("/api/auth/staff-directory",(_,res)=>res.json(db.prepare("SELECT id,name,role FROM staff ORDER BY name").all()));
app.get("/api/roles",auth,(_,res)=>res.json(ROLES));

/* ══ STAFF CRUD ═══════════════════════════════════════════ */
app.get("/api/staff",auth,adminOnly,(req,res)=>{
  const month=req.query.month||monthKey(), today=todayStr(), thisWk=isoWeek(today);
  const list=db.prepare("SELECT id,name,role,created_at FROM staff ORDER BY name").all();
  const result=list.map(s=>{
    const monthly=db.prepare("SELECT * FROM monthly_scores WHERE staff_id=? AND month=?").get(s.id,month);
    const todayE=db.prepare("SELECT * FROM daily_entries WHERE staff_id=? AND date=?").get(s.id,today);
    const wkAgg=aggregateEntries(getWeekEntries(s.id,thisWk));
    const moAgg=aggregateEntries(getMonthEntries(s.id,month));
    const tgt=getTargets(s.id);
    const monthlyPct=monthly?computePct(s.role,JSON.parse(monthly.scores_json)):null;
    const util=tgt.daily_capacity&&moAgg?.days?Math.round(moAgg.totalClients/(tgt.daily_capacity*moAgg.days)*100):null;
    const activePip=db.prepare("SELECT id FROM pips WHERE staff_id=? AND status='active'").get(s.id);
    return {
      ...s, roleLabel:ROLES[s.role]?.label, group:ROLES[s.role]?.group,
      monthlyScore:monthlyPct, disqualified:monthly?!!monthly.disqualified:false, note:monthly?.note||"",
      todayScore:todayE?.score??null,
      weekAvg:wkAgg?.avgScore??null, weekRevenue:wkAgg?.totalRevenue??0,
      monthAvg:moAgg?.avgScore??null, monthRevenue:moAgg?.totalRevenue??0,
      monthOT:moAgg?.totalOT??0, monthWigs:moAgg?.totalWigs??0,
      monthReviews:moAgg?.totalReviews??0, monthClients:moAgg?.totalClients??0,
      monthRebooked:moAgg?.totalRebooked??0, monthRebooking:moAgg?.rebookingRate??null,
      monthNoShows:moAgg?.totalNoShows??0, monthNoShowRate:moAgg?.noShowRate??null,
      monthRetail:moAgg?.totalRetail??0, monthRedos:moAgg?.totalRedos??0,
      monthAvgSpend:moAgg?.avgSpend??null, utilisation:util,
      monthReviewAvg:moAgg?.reviewAvg??null,
      targets:tgt, promotionReady:checkPromotion(s.id,s.role), activePip:!!activePip,
    };
  });
  res.json({month,staff:result});
});

app.post("/api/staff",auth,adminOnly,(req,res)=>{
  const {name,role,pin}=req.body;
  if(!name||!role||!pin) return res.status(400).json({error:"name,role,pin required"});
  if(!ROLES[role]) return res.status(400).json({error:"Unknown role"});
  if(String(pin).length<4) return res.status(400).json({error:"PIN must be 4+ digits"});
  const info=db.prepare("INSERT INTO staff (name,role,pin_hash) VALUES (?,?,?)").run(name.trim(),role,bcrypt.hashSync(String(pin),10));
  res.json({id:info.lastInsertRowid,name,role});
});
app.put("/api/staff/:id",auth,adminOnly,(req,res)=>{
  const {name,role,pin}=req.body, s=db.prepare("SELECT * FROM staff WHERE id=?").get(req.params.id);
  if(!s) return res.status(404).json({error:"Not found"});
  let ph=s.pin_hash;
  if(pin){if(String(pin).length<4)return res.status(400).json({error:"PIN 4+ digits"}); ph=bcrypt.hashSync(String(pin),10);}
  db.prepare("UPDATE staff SET name=?,role=?,pin_hash=? WHERE id=?").run(name||s.name,role||s.role,ph,s.id);
  res.json({ok:true});
});
app.delete("/api/staff/:id",auth,adminOnly,(req,res)=>{
  db.prepare("DELETE FROM staff WHERE id=?").run(req.params.id);
  res.json({ok:true});
});

/* ══ STAFF PROFILE (full drill-down) ══════════════════════ */
app.get("/api/staff/:id/profile",auth,adminOnly,(req,res)=>{
  const s=db.prepare("SELECT id,name,role,created_at FROM staff WHERE id=?").get(req.params.id);
  if(!s) return res.status(404).json({error:"Not found"});
  const cfg=ROLES[s.role];
  // Last 6 months of monthly scores
  const months=[]; const now=new Date();
  for(let i=5;i>=0;i--){ const d=new Date(now); d.setMonth(d.getMonth()-i); months.push(monthKey(d)); }
  const monthlyHistory=months.map(m=>{
    const rec=db.prepare("SELECT * FROM monthly_scores WHERE staff_id=? AND month=?").get(s.id,m);
    const moAgg=aggregateEntries(getMonthEntries(s.id,m));
    if(!rec&&!moAgg) return {month:m,score:null,dailyAvg:null};
    const pct=rec?computePct(s.role,JSON.parse(rec.scores_json)):null;
    return {month:m,score:pct,dailyAvg:moAgg?.avgScore??null,revenue:moAgg?.totalRevenue??0,clients:moAgg?.totalClients??0,wigs:moAgg?.totalWigs??0,rebooking:moAgg?.rebookingRate??null};
  });
  // Active PIP
  const activePip=db.prepare("SELECT * FROM pips WHERE staff_id=? AND status='active' ORDER BY created_at DESC LIMIT 1").get(s.id);
  const pipCheckins=activePip?db.prepare("SELECT * FROM pip_checkins WHERE pip_id=? ORDER BY date DESC LIMIT 5").all(activePip.id):[];
  // Recent coaching notes
  const coaching=db.prepare("SELECT * FROM coaching_notes WHERE staff_id=? ORDER BY date DESC LIMIT 10").all(s.id);
  // Attendance this month
  const attMonth=monthKey();
  const attendance=db.prepare("SELECT * FROM attendance_log WHERE staff_id=? AND date LIKE ? ORDER BY date").all(s.id,`${attMonth}%`);
  const attSummary={ total:attendance.length, late:attendance.filter(a=>a.status==="late").length, absent:attendance.filter(a=>a.status==="absent").length, excused:attendance.filter(a=>a.status==="excused").length };
  // Targets
  const targets=getTargets(s.id);
  // Promotion
  const promotion=checkPromotion(s.id,s.role);
  // This month stats
  const curMonth=monthKey();
  const curAgg=aggregateEntries(getMonthEntries(s.id,curMonth));
  res.json({staff:{...s,roleLabel:cfg?.label,group:cfg?.group,target:cfg?.target,minPass:cfg?.minPass},monthlyHistory,activePip,pipCheckins,coaching,attSummary,attendance,targets,promotion,curAgg});
});

/* ══ STAFF TARGETS ════════════════════════════════════════ */
app.put("/api/staff/:id/targets",auth,adminOnly,(req,res)=>{
  const {monthly_revenue_target,daily_capacity,rebooking_target,monthly_salary}=req.body;
  db.prepare(`INSERT INTO staff_targets (staff_id,monthly_revenue_target,daily_capacity,rebooking_target,monthly_salary,updated_at) VALUES (?,?,?,?,?,datetime('now')) ON CONFLICT(staff_id) DO UPDATE SET monthly_revenue_target=excluded.monthly_revenue_target,daily_capacity=excluded.daily_capacity,rebooking_target=excluded.rebooking_target,monthly_salary=excluded.monthly_salary,updated_at=datetime('now')`).run(req.params.id,monthly_revenue_target||0,daily_capacity||8,rebooking_target||70,monthly_salary||0);
  res.json({ok:true});
});

/* ══ MONTHLY SCORES ═══════════════════════════════════════ */
app.put("/api/staff/:id/monthly",auth,adminOnly,(req,res)=>{
  const {month,scores,disqualified,note,bonus_override}=req.body, m=month||monthKey();
  if(!db.prepare("SELECT id FROM staff WHERE id=?").get(req.params.id)) return res.status(404).json({error:"Not found"});
  if(!db.prepare("SELECT id FROM staff WHERE id=?").get(req.params.id)) return res.status(404).json({error:"Not found"});
  db.prepare(`INSERT INTO monthly_scores (staff_id,month,scores_json,disqualified,note,bonus_override,updated_at) VALUES (?,?,?,?,?,?,datetime('now')) ON CONFLICT(staff_id,month) DO UPDATE SET scores_json=excluded.scores_json,disqualified=excluded.disqualified,note=excluded.note,bonus_override=excluded.bonus_override,updated_at=datetime('now')`).run(req.params.id,m,JSON.stringify(scores||{}),disqualified?1:0,note||"",bonus_override!=null?Number(bonus_override):null);
  res.json({ok:true});
});
app.get("/api/staff/:id/monthly/:month",auth,(req,res)=>{
  if(req.user.role!=="admin"&&Number(req.user.staffId)!==Number(req.params.id)) return res.status(403).json({error:"Forbidden"});
  const s=db.prepare("SELECT id,name,role FROM staff WHERE id=?").get(req.params.id);
  if(!s) return res.status(404).json({error:"Not found"});
  const cfg=ROLES[s.role], rec=db.prepare("SELECT * FROM monthly_scores WHERE staff_id=? AND month=?").get(s.id,req.params.month);
  if(!rec) return res.json({staff:{...s,roleLabel:cfg?.label,group:cfg?.group},month:req.params.month,hasData:false});
  const scores=JSON.parse(rec.scores_json), pct=computePct(s.role,scores), rating=getRating(pct);
  const calcBonus2=cfg.group==="Stylist"&&!rec.disqualified?getBonus(pct):null;
  const bonusOverride2=rec.bonus_override!=null?Number(rec.bonus_override):null;
  const tgt2=getTargets(s.id);
  res.json({staff:{...s,roleLabel:cfg?.label,group:cfg?.group},month:req.params.month,hasData:true,pillars:cfg.pillars,scores,pct,target:cfg.target,minPass:cfg.minPass,rating,disqualified:!!rec.disqualified,note:rec.note,bonus:bonusOverride2!=null?bonusOverride2:calcBonus2,calcBonus:calcBonus2,bonusOverride:bonusOverride2,salary:tgt2.monthly_salary||0});
});

/* ══ DAILY ENTRIES ════════════════════════════════════════ */
app.put("/api/staff/:id/daily",auth,adminOnly,(req,res)=>{
  const {date,score,overtime_minutes=0,revenue=0,clients_served=0,new_clients=0,returning_clients=0,clients_rebooked=0,no_shows=0,retail_sales=0,redos=0,photos_taken=0,wigs_added=0,inquiries=0,inquiries_converted=0,reviews_received=0,review_score_avg=0,complaints=0,note=""}=req.body;
  if(score==null) return res.status(400).json({error:"score required"});
  db.prepare(`INSERT INTO daily_entries (staff_id,date,score,overtime_minutes,revenue,clients_served,new_clients,returning_clients,clients_rebooked,no_shows,retail_sales,redos,photos_taken,wigs_added,inquiries,inquiries_converted,reviews_received,review_score_avg,complaints,note) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(staff_id,date) DO UPDATE SET score=excluded.score,overtime_minutes=excluded.overtime_minutes,revenue=excluded.revenue,clients_served=excluded.clients_served,new_clients=excluded.new_clients,returning_clients=excluded.returning_clients,clients_rebooked=excluded.clients_rebooked,no_shows=excluded.no_shows,retail_sales=excluded.retail_sales,redos=excluded.redos,photos_taken=excluded.photos_taken,wigs_added=excluded.wigs_added,inquiries=excluded.inquiries,inquiries_converted=excluded.inquiries_converted,reviews_received=excluded.reviews_received,review_score_avg=excluded.review_score_avg,complaints=excluded.complaints,note=excluded.note`).run(req.params.id,date||todayStr(),Number(score),Number(overtime_minutes),Number(revenue),Number(clients_served),Number(new_clients),Number(returning_clients),Number(clients_rebooked),Number(no_shows),Number(retail_sales),Number(redos),Number(photos_taken),Number(wigs_added),Number(inquiries),Number(inquiries_converted),Number(reviews_received),Number(review_score_avg),Number(complaints),note);
  res.json({ok:true});
});
app.get("/api/staff/:id/daily",auth,(req,res)=>{
  if(req.user.role!=="admin"&&Number(req.user.staffId)!==Number(req.params.id)) return res.status(403).json({error:"Forbidden"});
  const month=req.query.month||monthKey();
  res.json(db.prepare(`SELECT * FROM daily_entries WHERE staff_id=? AND date LIKE ? ORDER BY date`).all(req.params.id,`${month}%`));
});
app.get("/api/staff/:id/weekly/:week",auth,(req,res)=>{
  if(req.user.role!=="admin"&&Number(req.user.staffId)!==Number(req.params.id)) return res.status(403).json({error:"Forbidden"});
  const entries=getWeekEntries(req.params.id,req.params.week);
  res.json({week:req.params.week,entries,summary:aggregateEntries(entries)});
});

/* ══ PAYROLL ══════════════════════════════════════════════ */
app.get("/api/admin/payroll/:month",auth,adminOnly,(req,res)=>{
  const {month}=req.params;
  const staff=db.prepare("SELECT id,name,role FROM staff ORDER BY name").all();
  const rows=staff.map(s=>{
    const cfg=ROLES[s.role];
    const rec=db.prepare("SELECT * FROM monthly_scores WHERE staff_id=? AND month=?").get(s.id,month);
    const moAgg=aggregateEntries(getMonthEntries(s.id,month));
    const tgt=getTargets(s.id);
    const pct=rec?computePct(s.role,JSON.parse(rec.scores_json)):null;
    const disq=rec?!!rec.disqualified:false;
    const rating=pct!=null?getRating(pct):null;
    const calcBonus=pct!=null&&cfg?.group==="Stylist"&&!disq?getBonus(pct):0;
    const bonusOverride=rec?.bonus_override!=null?Number(rec.bonus_override):null;
    const finalBonus=bonusOverride!=null?bonusOverride:calcBonus;
    const salary=tgt.monthly_salary||0;
    const deductions = db.prepare(
      "SELECT * FROM salary_deductions WHERE staff_id=? AND month=? ORDER BY created_at"
    ).all(s.id, month);
    const totalDeductions = deductions.reduce((a,d)=>a+d.amount,0);
    const netPay = Math.max(0, salary - totalDeductions + finalBonus);
    return { id:s.id, name:s.name, role:s.role, roleLabel:cfg?.label, group:cfg?.group,
      monthlyScore:pct, rating:rating?.label||"No data", bonus:finalBonus, calcBonus, bonusOverride, disqualified:disq,
      salary, deductions, totalDeductions, netPay,
      totalPay:salary+finalBonus,
      revenue:moAgg?.totalRevenue||0, clients:moAgg?.totalClients||0,
      wigs:moAgg?.totalWigs||0, reviewAvg:moAgg?.reviewAvg||null };
  });
  const totalBonus=rows.reduce((a,r)=>a+r.bonus,0);
  const totalSalary=rows.reduce((a,r)=>a+r.salary,0);
  const totalDeductions=rows.reduce((a,r)=>a+r.totalDeductions,0);
  const totalRevenue=rows.reduce((a,r)=>a+r.revenue,0);
  const totalPay=rows.reduce((a,r)=>a+r.totalPay,0);
  const totalNetPay=rows.reduce((a,r)=>a+r.netPay,0);
  res.json({month,rows,totalBonus,totalSalary,totalDeductions,totalRevenue,totalPay,totalNetPay});
});

/* ══ PIPs ══════════════════════════════════════════════════ */
app.get("/api/pips",auth,adminOnly,(req,res)=>{
  const status=req.query.status||"active";
  const rows=db.prepare(`SELECT p.*,s.name,s.role FROM pips p JOIN staff s ON s.id=p.staff_id WHERE p.status=? ORDER BY p.created_at DESC`).all(status);
  res.json(rows.map(r=>({...r,roleLabel:ROLES[r.role]?.label})));
});
app.post("/api/staff/:id/pip",auth,adminOnly,(req,res)=>{
  const {start_date,reason}=req.body;
  if(!reason) return res.status(400).json({error:"reason required"});
  // Close any existing active PIP first
  db.prepare("UPDATE pips SET status='extended',end_date=? WHERE staff_id=? AND status='active'").run(todayStr(),req.params.id);
  const info=db.prepare("INSERT INTO pips (staff_id,start_date,reason,created_by) VALUES (?,?,?,?)").run(req.params.id,start_date||todayStr(),reason,req.user.username||"admin");
  res.json({id:info.lastInsertRowid,ok:true});
});
app.put("/api/pip/:id",auth,adminOnly,(req,res)=>{
  const {status,outcome_note}=req.body;
  const end=["passed","failed","extended"].includes(status)?todayStr():null;
  db.prepare("UPDATE pips SET status=?,outcome_note=?,end_date=? WHERE id=?").run(status,outcome_note||"",end,req.params.id);
  res.json({ok:true});
});
app.post("/api/pip/:id/checkin",auth,adminOnly,(req,res)=>{
  const {date,score,note}=req.body;
  if(!note) return res.status(400).json({error:"note required"});
  db.prepare("INSERT INTO pip_checkins (pip_id,date,score,note) VALUES (?,?,?,?)").run(req.params.id,date||todayStr(),score||null,note);
  res.json({ok:true});
});
app.get("/api/pip/:id/checkins",auth,adminOnly,(req,res)=>{
  res.json(db.prepare("SELECT * FROM pip_checkins WHERE pip_id=? ORDER BY date DESC").all(req.params.id));
});

/* ══ COMPLAINTS ════════════════════════════════════════════ */
app.get("/api/complaints",auth,adminOnly,(req,res)=>{
  const status=req.query.status;
  const sql=status?`SELECT c.*,s.name AS staff_name FROM complaints c LEFT JOIN staff s ON s.id=c.staff_id WHERE c.status=? ORDER BY c.date DESC`:`SELECT c.*,s.name AS staff_name FROM complaints c LEFT JOIN staff s ON s.id=c.staff_id ORDER BY c.date DESC`;
  res.json(status?db.prepare(sql).all(status):db.prepare(sql).all());
});
app.post("/api/complaints",auth,adminOnly,(req,res)=>{
  const {date,client_name,staff_id,description,severity}=req.body;
  if(!description) return res.status(400).json({error:"description required"});
  const info=db.prepare("INSERT INTO complaints (date,client_name,staff_id,description,severity) VALUES (?,?,?,?,?)").run(date||todayStr(),client_name||"Anonymous",staff_id||null,description,severity||"medium");
  res.json({id:info.lastInsertRowid,ok:true});
});
app.put("/api/complaints/:id",auth,adminOnly,(req,res)=>{
  const {status,resolution}=req.body;
  const resolved=status==="resolved"?todayStr():null;
  db.prepare("UPDATE complaints SET status=?,resolution=?,resolved_at=? WHERE id=?").run(status,resolution||"",resolved,req.params.id);
  res.json({ok:true});
});
app.delete("/api/complaints/:id",auth,adminOnly,(req,res)=>{ db.prepare("DELETE FROM complaints WHERE id=?").run(req.params.id); res.json({ok:true}); });

/* ══ COACHING NOTES ════════════════════════════════════════ */
app.get("/api/staff/:id/coaching",auth,adminOnly,(req,res)=>{
  res.json(db.prepare("SELECT * FROM coaching_notes WHERE staff_id=? ORDER BY date DESC").all(req.params.id));
});
app.post("/api/staff/:id/coaching",auth,adminOnly,(req,res)=>{
  const {date,note,type}=req.body;
  if(!note) return res.status(400).json({error:"note required"});
  db.prepare("INSERT INTO coaching_notes (staff_id,date,note,type,created_by) VALUES (?,?,?,?,?)").run(req.params.id,date||todayStr(),note,type||"general",req.user.username||"admin");
  res.json({ok:true});
});
app.delete("/api/coaching/:id",auth,adminOnly,(req,res)=>{ db.prepare("DELETE FROM coaching_notes WHERE id=?").run(req.params.id); res.json({ok:true}); });

/* ══ ATTENDANCE ════════════════════════════════════════════ */
app.get("/api/attendance",auth,adminOnly,(req,res)=>{
  const month=req.query.month||monthKey();
  const rows=db.prepare(`SELECT a.*,s.name,s.role FROM attendance_log a JOIN staff s ON s.id=a.staff_id WHERE a.date LIKE ? ORDER BY a.date,s.name`).all(`${month}%`);
  res.json(rows);
});
app.put("/api/staff/:id/attendance",auth,adminOnly,(req,res)=>{
  const {date,status,minutes_late,note}=req.body;
  if(!status) return res.status(400).json({error:"status required"});
  db.prepare(`INSERT INTO attendance_log (staff_id,date,status,minutes_late,note) VALUES (?,?,?,?,?) ON CONFLICT(staff_id,date) DO UPDATE SET status=excluded.status,minutes_late=excluded.minutes_late,note=excluded.note`).run(req.params.id,date||todayStr(),status,minutes_late||0,note||"");
  res.json({ok:true});
});
app.delete("/api/attendance/:id",auth,adminOnly,(req,res)=>{ db.prepare("DELETE FROM attendance_log WHERE id=?").run(req.params.id); res.json({ok:true}); });

/* ══ ADMIN USERS (founder only) ════════════════════════════ */
app.get("/api/admin/users",auth,founderOnly,(_,res)=>{
  res.json(db.prepare("SELECT id,username,admin_role,created_at FROM admin_users ORDER BY created_at").all());
});
app.post("/api/admin/users",auth,founderOnly,(req,res)=>{
  const {username,password,admin_role}=req.body;
  if(!username||!password) return res.status(400).json({error:"username and password required"});
  if(password.length<6) return res.status(400).json({error:"Password must be 6+ characters"});
  if(username==="founder") return res.status(400).json({error:"Reserved username"});
  try {
    const info=db.prepare("INSERT INTO admin_users (username,password_hash,admin_role) VALUES (?,?,?)").run(username.trim(),bcrypt.hashSync(password,10),admin_role||"ops_manager");
    res.json({id:info.lastInsertRowid,ok:true});
  } catch(e) { res.status(400).json({error:"Username already exists"}); }
});
app.put("/api/admin/users/:id",auth,founderOnly,(req,res)=>{
  const {password,admin_role}=req.body, u=db.prepare("SELECT * FROM admin_users WHERE id=?").get(req.params.id);
  if(!u) return res.status(404).json({error:"Not found"});
  if(password){if(password.length<6)return res.status(400).json({error:"Password 6+ chars"}); db.prepare("UPDATE admin_users SET password_hash=? WHERE id=?").run(bcrypt.hashSync(password,10),u.id);}
  if(admin_role) db.prepare("UPDATE admin_users SET admin_role=? WHERE id=?").run(admin_role,u.id);
  res.json({ok:true});
});
app.delete("/api/admin/users/:id",auth,founderOnly,(req,res)=>{ db.prepare("DELETE FROM admin_users WHERE id=?").run(req.params.id); res.json({ok:true}); });

app.post("/api/admin/change-password",auth,adminOnly,(req,res)=>{
  const {current_password,new_password}=req.body;
  if(!new_password||new_password.length<6) return res.status(400).json({error:"New password must be 6+ characters"});
  const {username,adminRole}=req.user;
  if(username==="founder"){
    if(current_password!==ADMIN_PASSWORD) return res.status(401).json({error:"Incorrect current password"});
    return res.json({ok:true,message:"To change the founder password, update ADMIN_PASSWORD in your .env file and restart the server."});
  }
  const u=db.prepare("SELECT * FROM admin_users WHERE username=?").get(username);
  if(!u) return res.status(404).json({error:"Account not found"});
  if(!bcrypt.compareSync(current_password,u.password_hash)) return res.status(401).json({error:"Incorrect current password"});
  db.prepare("UPDATE admin_users SET password_hash=? WHERE id=?").run(bcrypt.hashSync(new_password,10),u.id);
  res.json({ok:true});
});

/* ══ FOUNDER DASHBOARD ════════════════════════════════════ */
app.get("/api/admin/founder-dashboard",auth,adminOnly,(req,res)=>{
  const week=req.query.week||isoWeek(todayStr()), prev=prevWeekStr(week);
  const thisData=founderMetrics(week);
  const prevAgg=aggregateEntries(getAllStaffWeekEntries(prev));
  res.json({...thisData,prevAgg});
});

/* ══ PROMOTIONS ════════════════════════════════════════════ */
app.get("/api/admin/promotions",auth,adminOnly,(_,res)=>{
  const staff=db.prepare("SELECT id,name,role FROM staff ORDER BY name").all();
  res.json(staff.map(s=>({...s,roleLabel:ROLES[s.role]?.label,promotion:checkPromotion(s.id,s.role)})).filter(s=>s.promotion));
});

/* ══ ME (staff self) ═══════════════════════════════════════ */
app.get("/api/me",auth,(req,res)=>{
  if(req.user.role!=="staff") return res.status(403).json({error:"Staff session required"});
  const sid=req.user.staffId, month=req.query.month||monthKey(), today=todayStr();
  const s=db.prepare("SELECT id,name,role FROM staff WHERE id=?").get(sid);
  if(!s) return res.status(404).json({error:"Not found"});
  const cfg=ROLES[s.role];
  const monthly=db.prepare("SELECT * FROM monthly_scores WHERE staff_id=? AND month=?").get(sid,month);
  const targets=getTargets(sid);
  let formalMonth=null;
  if(monthly){ const scores=JSON.parse(monthly.scores_json), pct=computePct(s.role,scores); formalMonth={scores,pct,pillars:cfg.pillars,rating:getRating(pct),disqualified:!!monthly.disqualified,note:monthly.note,bonus:cfg.group==="Stylist"&&!monthly.disqualified?getBonus(pct):null}; }
  const todayEntry=db.prepare("SELECT * FROM daily_entries WHERE staff_id=? AND date=?").get(sid,today);
  const weekEntries=getWeekEntries(sid,isoWeek(today));
  const monthEntries=getMonthEntries(sid,month);
  const monthAgg=aggregateEntries(monthEntries);
  const util=targets.daily_capacity&&monthAgg?.days?Math.round(monthAgg.totalClients/(targets.daily_capacity*monthAgg.days)*100):null;
  res.json({staff:{...s,roleLabel:cfg.label,group:cfg.group,target:cfg.target,minPass:cfg.minPass},month,targets,today:todayEntry,thisWeek:{entries:weekEntries,summary:aggregateEntries(weekEntries)},thisMonth:{summary:{...monthAgg,utilisation:util},formal:formalMonth},promotionReady:checkPromotion(sid,s.role)});
});
app.get("/api/staff/:id/daily",auth,(req,res)=>{
  if(req.user.role!=="admin"&&Number(req.user.staffId)!==Number(req.params.id)) return res.status(403).json({error:"Forbidden"});
  const month=req.query.month||monthKey();
  res.json(db.prepare(`SELECT * FROM daily_entries WHERE staff_id=? AND date LIKE ? ORDER BY date`).all(req.params.id,`${month}%`));
});


/* ══ CAREER PATHS (editable) ══════════════════════════════ */
function seedCareerPaths() {
  const count = db.prepare("SELECT COUNT(*) AS n FROM career_paths").get().n;
  if (count > 0) return; // already seeded
  const insert = db.prepare(`INSERT INTO career_paths (track_key,track_name,track_icon,track_color,level_order,title,salary_min,salary_max,benefits,badge) VALUES (?,?,?,?,?,?,?,?,?,?)`);
  Object.entries(CAREER_PATHS).forEach(([key, track]) => {
    track.levels.forEach((lvl, i) => {
      insert.run(key, track.name, track.icon||'', track.color, i, lvl.title, lvl.min, lvl.max||null, lvl.benefits, lvl.badge||'');
    });
  });
}
seedCareerPaths();

function getCareerPathsFromDB() {
  const rows = db.prepare("SELECT * FROM career_paths ORDER BY track_key, level_order").all();
  const result = {};
  rows.forEach(r => {
    if (!result[r.track_key]) result[r.track_key] = { name: r.track_name, icon: r.track_icon, color: r.track_color, logic: true, levels: [] };
    result[r.track_key].levels.push({ id: r.id, title: r.title, min: r.salary_min, max: r.salary_max, benefits: r.benefits, badge: r.badge, level_order: r.level_order });
  });
  return result;
}

app.get("/api/career-paths", auth, (_req, res) => res.json(getCareerPathsFromDB()));

// Update a single level
app.put("/api/career-paths/:id", auth, adminOnly, (req, res) => {
  const { title, salary_min, salary_max, benefits, badge, level_order } = req.body;
  const row = db.prepare("SELECT * FROM career_paths WHERE id=?").get(req.params.id);
  if (!row) return res.status(404).json({ error: "Not found" });
  db.prepare(`UPDATE career_paths SET title=?,salary_min=?,salary_max=?,benefits=?,badge=?,level_order=?,updated_at=datetime('now') WHERE id=?`)
    .run(title??row.title, salary_min!=null?Number(salary_min):row.salary_min, salary_max?Number(salary_max):null, benefits??row.benefits, badge??row.badge, level_order!=null?Number(level_order):row.level_order, row.id);
  res.json({ ok: true });
});

// Update track metadata (name, icon, color)
app.put("/api/career-paths/track/:key", auth, adminOnly, (req, res) => {
  const { track_name, track_icon, track_color } = req.body;
  const rows = db.prepare("SELECT id FROM career_paths WHERE track_key=?").all(req.params.key);
  if (!rows.length) return res.status(404).json({ error: "Track not found" });
  db.prepare("UPDATE career_paths SET track_name=?,track_icon=?,track_color=?,updated_at=datetime('now') WHERE track_key=?")
    .run(track_name, track_icon, track_color, req.params.key);
  res.json({ ok: true });
});

// Add a new level to a track
app.post("/api/career-paths/:key/levels", auth, adminOnly, (req, res) => {
  const { title, salary_min, salary_max, benefits, badge } = req.body;
  if (!title || salary_min == null) return res.status(400).json({ error: "title and salary_min required" });
  const track = db.prepare("SELECT track_name,track_icon,track_color FROM career_paths WHERE track_key=? LIMIT 1").get(req.params.key);
  if (!track) return res.status(404).json({ error: "Track not found" });
  const maxOrder = db.prepare("SELECT MAX(level_order) AS m FROM career_paths WHERE track_key=?").get(req.params.key).m || 0;
  const info = db.prepare("INSERT INTO career_paths (track_key,track_name,track_icon,track_color,level_order,title,salary_min,salary_max,benefits,badge) VALUES (?,?,?,?,?,?,?,?,?,?)")
    .run(req.params.key, track.track_name, track.track_icon, track.track_color, maxOrder+1, title.trim(), Number(salary_min), salary_max?Number(salary_max):null, benefits||'', badge||'');
  res.json({ id: info.lastInsertRowid, ok: true });
});

// Add new track entirely
app.post("/api/career-paths/tracks", auth, adminOnly, (req, res) => {
  const { key, track_name, track_icon, track_color } = req.body;
  if (!key || !track_name) return res.status(400).json({ error: "key and track_name required" });
  const exists = db.prepare("SELECT id FROM career_paths WHERE track_key=? LIMIT 1").get(key);
  if (exists) return res.status(400).json({ error: "Track key already exists" });
  // Insert a placeholder first level
  db.prepare("INSERT INTO career_paths (track_key,track_name,track_icon,track_color,level_order,title,salary_min,benefits,badge) VALUES (?,?,?,?,0,'Entry Level',0,'Basic','')")
    .run(key, track_name.trim(), track_icon||'📌', track_color||'#5c1233');
  res.json({ ok: true });
});

// Delete a level
app.delete("/api/career-paths/:id", auth, adminOnly, (req, res) => {
  db.prepare("DELETE FROM career_paths WHERE id=?").run(req.params.id);
  res.json({ ok: true });
});

// Delete entire track
app.delete("/api/career-paths/track/:key", auth, adminOnly, (req, res) => {
  db.prepare("DELETE FROM career_paths WHERE track_key=?").run(req.params.key);
  res.json({ ok: true });
});

/* ══ STATIC ════════════════════════════════════════════════ */
app.use(express.static(path.join(__dirname,"..","client")));
app.get("*",(_,res)=>res.sendFile(path.join(__dirname,"..","client","index.html")));
app.listen(PORT,()=>{ console.log(`TOUCH'D KPI → http://localhost:${PORT}`); });
