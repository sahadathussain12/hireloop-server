const express = require("express");
const cors = require("cors");
const { MongoClient } = require("mongodb");
require("dotenv").config();

const app = express();
const port = process.env.PORT || 5000;

app.use(cors());
app.use(express.json());

app.get("/", (req, res) => {
  res.send("Hello World!");
});

const client = new MongoClient(process.env.MONGO_URI);

async function connectToMongoDB() {
  try {
    await client.connect();

    const db = client.db("hireloop");
    const JobsCollection = db.collection("jobs");
    const CompaniesCollection = db.collection("companies");

    // ========== Jobs Routes ==========
    app.post("/api/jobs", async (req, res) => {
      try {
        const job = {
          ...req.body,
          status: req.body.status || "active",
          createdAt: new Date(),
        };
        const result = await JobsCollection.insertOne(job);
        res.send(result);
      } catch (error) {
        console.error("Error inserting job:", error);
        res.status(500).send({ error: "Failed to insert" });
      }
    });

    app.get("/api/jobs", async (req, res) => {
      try {
        const query = {};
        if (req.query.companyId) {
          query.companyId = req.query.companyId;
        }
        if (req.query.status) {
          query.$or = [
            { status: req.query.status },
            { status: { $exists: false } },
          ];
        }
        const jobs = await JobsCollection.find(query).toArray();
        res.send(jobs);
      } catch (error) {
        console.error("Error fetching jobs:", error);
        res.status(500).send({ error: "Failed to fetch jobs" });
      }
    });
    app.get("/api/mycompanies", async (req, res) => {
      try {
        const { recruiterId } = req.query;

        if (!recruiterId) {
          return res.status(400).json({
            success: false,
            message: "Recruiter ID is required",
          });
        }

        const company = await CompaniesCollection.findOne({
          recruiterId: String(recruiterId),
        });

        return res.status(200).json({
          success: true,
          company: company || null,
        });
      } catch (error) {
        console.error("Fetch Company Error:", error);

        return res.status(500).json({
          success: false,
          message: "Failed to fetch company",
          error: error.message,
        });
      }
    });

    app.post("/api/companies", async (req, res) => {
      try {
        const company = req.body;
        const result = await CompaniesCollection.insertOne(company);

        res.send(result);
      } catch (error) {
        console.error("Error inserting company:", error);
        res.status(500).send({ message: error.message });
      }
    });
    // ========== Companies Route (এখানে রাখতে হবে) ==========

    console.log("You successfully connected to MongoDB!");
  } catch (err) {
    console.error("MongoDB connection failed:", err);
  }
}

// Start Server
async function startServer() {
  await connectToMongoDB();

  app.listen(port, () => {
    console.log(`Example app listening on port ${port}`);
  });
}

startServer();
