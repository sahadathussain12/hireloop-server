const express = require("express");
const cors = require("cors");
const { MongoClient, ObjectId } = require("mongodb");
require("dotenv").config();
const app = express();
const port = process.env.PORT || 5000;
app.use(cors());
// Stripe webhook er jonno raw body lagbe, tai webhook route ta json parser er age
app.post("/api/stripe/webhook", express.raw({ type: "application/json" }), async (req, res) => {
  // TEST MODE: STRIPE_SECRET_KEY te sk_test_... key dile test card (4242 4242 4242 4242)
  // diye payment hobe, real taka katbe na. Live key (sk_live_) dile tobei real taka katbe.
  if (!process.env.STRIPE_SECRET_KEY) return res.status(503).json({ success: false, message: "Stripe not configured" });
  const stripe = require("stripe")(process.env.STRIPE_SECRET_KEY);
  let event;
  try {
    event = process.env.STRIPE_WEBHOOK_SECRET
      ? stripe.webhooks.constructEvent(req.body, req.headers["stripe-signature"], process.env.STRIPE_WEBHOOK_SECRET)
      : JSON.parse(req.body.toString());
  } catch (err) { return res.status(400).send(`Webhook error: ${err.message}`); }
  if(dbReady)await dbReady;
  if (event.type === "checkout.session.completed") {
    try { await activatePlanFromSession(event.data.object); } catch (e) { console.error("Plan activation failed:", e.message); }
  }
  res.json({ received: true });
});
app.use(express.json());
// Vercel: prothom request-e DB connect sesh na hole route pawa jabe na, tai opekkha
let dbReady=null;
app.use(async(req,res,next)=>{try{if(dbReady)await dbReady;next()}catch(e){res.status(503).json({success:false,message:"Database connection failed"})}});

// ---- Email (nodemailer) ----
// SMTP env na thakle crash korbe na, sudhu console e log korbe.
let mailer = null;
if (process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS) {
  mailer = require("nodemailer").createTransport({
    host: process.env.SMTP_HOST,
    port: Number(process.env.SMTP_PORT || 587),
    secure: process.env.SMTP_SECURE === "true",
    auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
  });
}
async function sendEmail(to, subject, text) {
  if (!to) return;
  if (!mailer) { console.log(`[email skipped - SMTP not configured] To: ${to} | ${subject}`); return; }
  try {
    await mailer.sendMail({ from: process.env.SMTP_FROM || process.env.SMTP_USER, to, subject, text });
    console.log(`[email sent] To: ${to} | ${subject}`);
  } catch (e) { console.error("Email send failed:", e.message); }
}

// Stripe checkout session theke plan activate (webhook + success callback duitai use kore)
let activatePlanFromSession = async () => {};

const SEEKER_PLANS = { free:{name:"Free",price:0,applyLimit:3,savedLimit:10}, pro:{name:"Pro",price:19,applyLimit:30,savedLimit:Infinity}, premium:{name:"Premium",price:39,applyLimit:Infinity,savedLimit:Infinity} };
const RECRUITER_PLANS = { free:{name:"Free",price:0,activeJobLimit:3}, growth:{name:"Growth",price:49,activeJobLimit:10}, enterprise:{name:"Enterprise",price:149,activeJobLimit:50} };
const APPLICATION_STATUSES = ["Applied","Under Review","Shortlisted","Rejected","Offered"];
const oid=(id)=>{try{return new ObjectId(id)}catch{return null}};
const idQuery=(id)=>{const o=oid(id);return o?{_id:o}:{_id:id}};
app.get("/",(req,res)=>res.send("HireLoop server is running"));
app.get("/api/plans",(req,res)=>res.json({seeker:SEEKER_PLANS,recruiter:RECRUITER_PLANS}));
const client = new MongoClient(process.env.MONGO_URI);
async function connectToMongoDB(){
  await client.connect();
  const db=client.db("hireloop");
  const Jobs=db.collection("jobs"), Companies=db.collection("companies"), Applications=db.collection("applications"), SavedJobs=db.collection("savedJobs"), Users=db.collection("user"), Payments=db.collection("payments");
  activatePlanFromSession = async (session) => {
    const { userId, plan, role, email } = session.metadata || {};
    if (!userId || !plan) return;
    if (await Payments.findOne({ transactionId: session.id })) return; // duplicate webhook guard
    await Payments.insertOne({ userId, email, role, plan, amount: (session.amount_total || 0) / 100,
      transactionId: session.id, status: "completed", mode: session.livemode ? "live" : "test", createdAt: new Date() });
    await Users.updateOne(idQuery(userId), { $set: { plan } });
  };
  app.get("/api/jobs",async(req,res)=>{try{const q={};
    if(req.query.companyId)q.companyId=req.query.companyId;
    if(req.query.recruiterId)q.recruiterId=req.query.recruiterId;
    if(req.query.status)q.status=req.query.status;
    if(req.query.type)q.type=req.query.type;
    if(req.query.category)q.category=req.query.category;
    if(req.query.location)q.location={$regex:req.query.location,$options:"i"};
    if(req.query.search)q.$or=["title","company","category","location"].map(f=>({[f]:{$regex:req.query.search,$options:"i"}}));
    if(req.query.minSalary)q.salaryMax={$gte:Number(req.query.minSalary)};
    res.send(await Jobs.find(q).sort({createdAt:-1}).toArray());
  }catch(e){res.status(500).send({error:"Failed to fetch jobs"})}});
  app.get("/api/jobs/:id",async(req,res)=>{const job=await Jobs.findOne(idQuery(req.params.id));
    if(!job)return res.status(404).json({success:false,message:"Job not found"});
    const similar=await Jobs.find({_id:{$ne:job._id},category:job.category,status:"active"}).limit(3).toArray();
    res.json({success:true,job,similar});});
  app.post("/api/jobs",async(req,res)=>{try{
    const {title,companyId,recruiterId,plan="free"}=req.body;
    if(!title)return res.status(400).json({success:false,message:"Job title is required"});
    if(companyId){const company=await Companies.findOne(idQuery(companyId));
      if(company&&company.status!=="approved")return res.status(403).json({success:false,message:"Company must be approved to post jobs"});}
    const limit=(RECRUITER_PLANS[plan]||RECRUITER_PLANS.free).activeJobLimit;
    if(recruiterId&&(await Jobs.countDocuments({recruiterId,status:"active"}))>=limit)
      return res.status(403).json({success:false,message:`Plan limit reached (${limit} active jobs). Upgrade your plan.`});
    const job={...req.body,status:req.body.status||"active",createdAt:new Date()};
    const result=await Jobs.insertOne(job);
    res.status(201).json({success:true,insertedId:result.insertedId,job});
  }catch(e){res.status(500).send({error:"Failed to insert job"})}});
  app.patch("/api/jobs/:id",async(req,res)=>{const{_id,...updates}=req.body;
    const r=await Jobs.updateOne(idQuery(req.params.id),{$set:{...updates,updatedAt:new Date()}});
    res.json({success:r.matchedCount>0,modifiedCount:r.modifiedCount});});
  app.delete("/api/jobs/:id",async(req,res)=>{const r=await Jobs.deleteOne(idQuery(req.params.id));res.json({success:r.deletedCount>0});});
  app.get("/api/companies",async(req,res)=>{const q={};
    if(req.query.status)q.status=req.query.status;
    if(req.query.industry)q.industry=req.query.industry;
    const companies=await Companies.find(q).sort({createdAt:-1}).toArray();
    for(const c of companies)c.openJobs=await Jobs.countDocuments({companyId:String(c._id),status:"active"});
    res.send(companies);});
  app.get("/api/companies/:id",async(req,res)=>{const company=await Companies.findOne(idQuery(req.params.id));
    if(!company)return res.status(404).json({success:false,message:"Company not found"});
    const jobs=await Jobs.find({companyId:String(company._id),status:"active"}).toArray();
    res.json({success:true,company,jobs});});
  app.get("/api/mycompanies",async(req,res)=>{const{recruiterId}=req.query;
    if(!recruiterId)return res.status(400).json({success:false,message:"Recruiter ID is required"});
    const company=await Companies.findOne({recruiterId:String(recruiterId)});
    res.json({success:true,company:company||null});});
  app.post("/api/companies",async(req,res)=>{try{
    if(!req.body.name)return res.status(400).json({success:false,message:"Company name is required"});
    const company={...req.body,status:"pending",createdAt:new Date()};
    const result=await Companies.insertOne(company);
    res.status(201).json({success:true,insertedId:result.insertedId,company});
  }catch(e){res.status(500).send({message:e.message})}});
  app.patch("/api/companies/:id",async(req,res)=>{const{_id,...updates}=req.body;
    const r=await Companies.updateOne(idQuery(req.params.id),{$set:{...updates,updatedAt:new Date()}});
    res.json({success:r.matchedCount>0,modifiedCount:r.modifiedCount});});
  app.post("/api/applications",async(req,res)=>{try{
    const{jobId,seekerId,plan="free"}=req.body;
    if(!jobId||!seekerId)return res.status(400).json({success:false,message:"jobId and seekerId are required"});
    if(await Applications.findOne({jobId,seekerId}))return res.status(409).json({success:false,message:"You already applied to this job"});
    const limit=(SEEKER_PLANS[plan]||SEEKER_PLANS.free).applyLimit;
    const monthStart=new Date();monthStart.setDate(1);monthStart.setHours(0,0,0,0);
    if((await Applications.countDocuments({seekerId,createdAt:{$gte:monthStart}}))>=limit)
      return res.status(403).json({success:false,message:`Monthly application limit reached (${limit}). Upgrade your plan.`});
    const job=await Jobs.findOne(idQuery(jobId));
    const application={...req.body,jobTitle:job?.title,company:job?.company,status:"Applied",createdAt:new Date()};
    const result=await Applications.insertOne(application);
    res.status(201).json({success:true,insertedId:result.insertedId,application});
  }catch(e){res.status(500).json({success:false,message:e.message})}});
  app.get("/api/applications",async(req,res)=>{const q={};
    if(req.query.seekerId)q.seekerId=req.query.seekerId;
    if(req.query.jobId)q.jobId=req.query.jobId;
    if(req.query.status)q.status=req.query.status;
    res.send(await Applications.find(q).sort({createdAt:-1}).toArray());});
  app.patch("/api/applications/:id",async(req,res)=>{
    if(req.body.status&&!APPLICATION_STATUSES.includes(req.body.status))return res.status(400).json({success:false,message:"Invalid status"});
    const before=await Applications.findOne(idQuery(req.params.id));
    const r=await Applications.updateOne(idQuery(req.params.id),{$set:{status:req.body.status,updatedAt:new Date()}});
    if(before&&req.body.status&&before.status!==req.body.status){
      let to=before.seekerEmail||before.email;
      if(!to&&before.seekerId){const u=await Users.findOne(idQuery(before.seekerId));to=u?.email;}
      sendEmail(to,`HireLoop: Your application status is now "${req.body.status}"`,
        `Hello,\n\nYour application for "${before.jobTitle||"a job"}"${before.company?` at ${before.company}`:""} is now: ${req.body.status}.\n\nLog in to HireLoop to see details.\n\n- HireLoop Team`);
    }
    res.json({success:r.matchedCount>0});});
  app.post("/api/saved-jobs",async(req,res)=>{
    const{seekerId,jobId,plan="free"}=req.body;
    if(!seekerId||!jobId)return res.status(400).json({success:false,message:"seekerId and jobId are required"});
    if(await SavedJobs.findOne({seekerId,jobId}))return res.status(409).json({success:false,message:"Already saved"});
    const limit=(SEEKER_PLANS[plan]||SEEKER_PLANS.free).savedLimit;
    if((await SavedJobs.countDocuments({seekerId}))>=limit)return res.status(403).json({success:false,message:`Saved jobs limit reached (${limit}). Upgrade your plan.`});
    const job=await Jobs.findOne(idQuery(jobId));
    const saved={seekerId,jobId,jobTitle:job?.title,company:job?.company,location:job?.location,salaryMin:job?.salaryMin,salaryMax:job?.salaryMax,createdAt:new Date()};
    const result=await SavedJobs.insertOne(saved);
    res.status(201).json({success:true,insertedId:result.insertedId,saved});});
  app.get("/api/saved-jobs",async(req,res)=>{
    if(!req.query.seekerId)return res.status(400).json({success:false,message:"seekerId is required"});
    res.send(await SavedJobs.find({seekerId:req.query.seekerId}).sort({createdAt:-1}).toArray());});
  app.delete("/api/saved-jobs/:id",async(req,res)=>{const r=await SavedJobs.deleteOne(idQuery(req.params.id));res.json({success:r.deletedCount>0});});
  app.get("/api/users",async(req,res)=>{const q={};
    if(req.query.role)q.role=req.query.role;
    if(req.query.search)q.email={$regex:req.query.search,$options:"i"};
    res.send(await Users.find(q,{projection:{password:0}}).toArray());});
  app.patch("/api/users/:id",async(req,res)=>{const allowed={};
    ["role","plan","status","name","image","headline","bio","skills","resumeUrl"].forEach(k=>{if(req.body[k]!==undefined)allowed[k]=req.body[k]});
    const r=await Users.updateOne(idQuery(req.params.id),{$set:allowed});
    res.json({success:r.matchedCount>0});});
  app.post("/api/payments",async(req,res)=>{
    const payment={...req.body,status:req.body.status||"completed",createdAt:new Date()};
    const result=await Payments.insertOne(payment);
    if(payment.userId&&payment.plan)await Users.updateOne(idQuery(payment.userId),{$set:{plan:payment.plan}});
    res.status(201).json({success:true,insertedId:result.insertedId,payment});});
  app.get("/api/payments",async(req,res)=>{const q={};
    if(req.query.userId)q.userId=req.query.userId;
    if(req.query.email)q.email=req.query.email;
    res.send(await Payments.find(q).sort({createdAt:-1}).toArray());});
  // ---- Stripe Checkout (TEST MODE) ----
  // Test key (sk_test_...) + test card 4242 4242 4242 4242 diye kaj korbe, real taka katbe na.
  app.post("/api/stripe/create-checkout-session",async(req,res)=>{try{
    if(!process.env.STRIPE_SECRET_KEY)return res.status(503).json({success:false,message:"Stripe is not configured yet. Add STRIPE_SECRET_KEY (test key) in server env."});
    const{userId,email,role="seeker",plan}=req.body;
    const plans=role==="recruiter"?RECRUITER_PLANS:SEEKER_PLANS;
    if(!userId||!plans[plan]||plan==="free")return res.status(400).json({success:false,message:"Valid userId and paid plan are required"});
    const stripe=require("stripe")(process.env.STRIPE_SECRET_KEY);
    const clientUrl=process.env.CLIENT_URL||"http://localhost:3000";
    const session=await stripe.checkout.sessions.create({
      mode:"payment", customer_email:email||undefined,
      line_items:[{price_data:{currency:"usd",unit_amount:plans[plan].price*100,
        product_data:{name:`HireLoop ${plans[plan].name} Plan (${role})`}},quantity:1}],
      metadata:{userId:String(userId),email:email||"",role,plan},
      success_url:`${clientUrl}/dashboard/${role}/billing?payment=success&session_id={CHECKOUT_SESSION_ID}`,
      cancel_url:`${clientUrl}/dashboard/${role}/billing?payment=cancelled`,
    });
    res.json({success:true,url:session.url,sessionId:session.id});
  }catch(e){res.status(500).json({success:false,message:e.message})}});
  // Success page theke verify (webhook na thakleo plan activate hobe)
  app.get("/api/stripe/verify-session/:sessionId",async(req,res)=>{try{
    if(!process.env.STRIPE_SECRET_KEY)return res.status(503).json({success:false,message:"Stripe is not configured"});
    const stripe=require("stripe")(process.env.STRIPE_SECRET_KEY);
    const session=await stripe.checkout.sessions.retrieve(req.params.sessionId);
    if(session.payment_status!=="paid")return res.json({success:false,paid:false,message:"Payment not completed"});
    await activatePlanFromSession(session);
    res.json({success:true,paid:true,plan:session.metadata?.plan,mode:session.livemode?"live":"test"});
  }catch(e){res.status(500).json({success:false,message:e.message})}});
  app.get("/api/stats",async(req,res)=>{
    const[activeJobs,companies,seekers,recruiters,totalJobs,payments]=await Promise.all([
      Jobs.countDocuments({status:"active"}),Companies.countDocuments({status:"approved"}),
      Users.countDocuments({role:"seeker"}),Users.countDocuments({role:"recruiter"}),
      Jobs.countDocuments(),Payments.find().toArray()]);
    const revenue=payments.reduce((s,p)=>s+(Number(p.amount)||0),0);
    const jobsByCategory=await Jobs.aggregate([{$group:{_id:"$category",count:{$sum:1}}}]).toArray();
    res.json({activeJobs,companies,seekers,recruiters,totalJobs,totalUsers:seekers+recruiters,revenue,jobsByCategory});});
  console.log("You successfully connected to MongoDB!");
}
dbReady=connectToMongoDB().catch(err=>{console.error("MongoDB connection failed:",err);throw err});
if(require.main===module){dbReady.catch(()=>{}).finally(()=>app.listen(port,()=>console.log(`HireLoop server listening on port ${port}`)));}
module.exports=app;
