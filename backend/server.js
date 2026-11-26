import path from "path";
import fs from "fs/promises";
import express from "express";
import dotenv from "dotenv";

/*  Loading & processing the .env  ------------------------------ */
const dirname = import.meta.dirname;
dotenv.config({ path: path.join(dirname, ".env"), quiet: true });

const PORT = process.env.PORT || 8080;
const FRONTEND_DIR = path.join(dirname, "..", "frontend");
const LAST_DAY = 24; // Number of boxes in the calendar

if (!process.env.PRIZES_FILENAME) {
    console.error("PRIZES_FILENAME is not set (in backend/.env or as an environment variable)");
    process.exit(1);
}
const PRIZES_PATH = path.resolve(dirname, process.env.PRIZES_FILENAME);

/*  Loading & validating the prizes  ------------------------------ */
function validatePrizes(data) {
    if (!Number.isInteger(data?.year)) throw new Error(`"year" must be an integer`);
    if (!Number.isInteger(data.month) || data.month < 1 || data.month > 12) throw new Error(`"month" must be an integer between 1 and 12`);
    if (!Array.isArray(data.prizes)) throw new Error(`"prizes" must be an array`);

    data.prizes.forEach((prize, i) => {
        if (!Number.isInteger(prize?.day) || prize.day < 1 || prize.day > LAST_DAY) throw new Error(`prizes[${i}].day must be an integer between 1 and ${LAST_DAY}`);
        if (typeof prize.link !== "string" || !prize.link) throw new Error(`prizes[${i}].link must be a non-empty string`);
    });
}

// Read on every request so prizes.json can be edited without restarting the server
async function loadPrizes() {
    const prizes_content = await fs.readFile(PRIZES_PATH, "utf8");
    const prizes_data = JSON.parse(prizes_content);
    validatePrizes(prizes_data);
    return prizes_data;
}

/*  Route for getting current and old prizes  ------------------------------ */
/*
    Return the calendar state, only exposing the link of the current day:
    {
        year, month,
        now: <ISO date>,        // Server time, the client uses it to sync its countdown
        opens_at: <ISO date>,   // Day 1 at midnight
        closes_at: <ISO date>,  // Day after the last box at midnight
        opened_days: <number>,  // Number of boxes whose day has started (0 to 24)
        prizes: [{ day, link? }]
    }
*/
async function getAvailablePrizes(_, res) {
    let prizes_data;
    try {
        prizes_data = await loadPrizes();
    } catch (err) {
        console.error(`Error loading ${PRIZES_PATH}: ${err.message}`);
        return res.status(500).json({ error: "Unable to load prizes" });
    }

    const now = new Date();
    const { year, month } = prizes_data;
    const dayStart = (day) => new Date(year, month - 1, day);

    let opened_days = 0;
    while (opened_days < LAST_DAY && dayStart(opened_days + 1) <= now) opened_days++;

    const prizes = prizes_data.prizes
        .filter(prize => prize.day <= opened_days)
        .map(prize => ({
            day: prize.day,
            link: dayStart(prize.day + 1) <= now ? undefined : prize.link,
        }));

    res.json({
        year,
        month,
        now: now.toISOString(),
        opens_at: dayStart(1).toISOString(),
        closes_at: dayStart(LAST_DAY + 1).toISOString(),
        opened_days,
        prizes,
    });
}

/*  Main process  ------------------------------ */
async function main() {
    // Fail fast if the prizes file is missing or invalid
    try {
        await loadPrizes();
    } catch (err) {
        console.error(`Invalid prizes file ${PRIZES_PATH}: ${err.message}`);
        process.exit(1);
    }

    const app = express();

    app.use((req, res, next) => {
        const start = Date.now();
        res.on("finish", () => {
            console.log(`${req.method} ${req.originalUrl} ${res.statusCode} ${Date.now() - start}ms`);
        });
        next();
    });

    app.get("/api/health", (_, res) => res.json({ status: "ok" }));
    app.get("/api/available_prizes", getAvailablePrizes);

    app.use("/static", express.static(FRONTEND_DIR));
    app.use("/static", express.static(path.join(FRONTEND_DIR, "static")));

    app.use((req, res) => {
        if (req.path.startsWith("/static/")) {
            return res.status(404).send("404 page not found");
        }
        res.sendFile(path.join(FRONTEND_DIR, "index.html"));
    });

    app.listen(PORT, () => {
        console.log(`Server listening on http://localhost:${PORT}`);
    }).on("error", (err) => {
        console.error(`Error starting server: ${err.message}`);
        process.exit(1);
    });
}

main();
