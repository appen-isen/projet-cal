import path from "path";
import fs from "fs/promises";
import express from "express";
import cors from "cors";
import dotenv from "dotenv"

/*  Loading & processing the .env  ------------------------------ */
const dirname = import.meta.dirname;
dotenv.config({ path: path.join(dirname, ".env"), quiet: true });

const PORT = process.env.PORT || 8080;
const FRONTEND_DIR = path.join(dirname, "..", "frontend");
const PRIZES_FILENAME = path.join(dirname, process.env.PRIZES_FILENAME);

/*  Loading the prizes  ------------------------------ */
async function loadPrizes() {
    const prizes_content = await fs.readFile(path.resolve(dirname, PRIZES_FILENAME), "utf8");
    const prizes_data = JSON.parse(prizes_content);
    return prizes_data;
}

/*  Formatting date DD-MM-YYYY  ------------------------------ */
function formatDate(date) {
    const dd = String(date.getDate()).padStart(2, "0");
    const mm = String(date.getMonth() + 1).padStart(2, "0");
    return `${dd}-${mm}-${date.getFullYear()}`;
}

/*  Route for getting current and old prizes  ------------------------------ */
async function getAvailablePrizes(prizes_data, res) {
    const now = new Date();
    const available_prizes = [];

    const year = prizes_data.year;
    const month = prizes_data.month;

    for (const prize of prizes_data.prizes) {
        prize.availability_date = new Date(year, month-1, prize.day);
        prize.end_date = new Date(year, month-1, prize.day+1);
        if (prize.availability_date < now) {
            available_prizes.push(prize);
        }
    }

    res.json(available_prizes.map(p => ({
        date: formatDate(p.availability_date),
        link: p.end_date < now ? undefined : p.link
    })));
}

/*  Start the Express Server  ------------------------------ */
/*  Main process  ------------------------------ */
async function main() {
    const prizes_data = await loadPrizes();
        
    const app = express();

    app.use((req, res, next) => {
        const start = Date.now();
        res.on("finish", () => {
            console.log(`${req.method} ${req.originalUrl} ${res.statusCode} ${Date.now() - start}ms`);
        });
        next();
    });

    app.use(cors());

    app.get("/api/available_prizes", (_, res) => getAvailablePrizes(prizes_data, res));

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