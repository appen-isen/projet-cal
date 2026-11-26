import path from "path";
import fs from "fs/promises";
import express from "express";
import cors from "cors";
import dotenv from "dotenv"

const dirname = import.meta.dirname;
dotenv.config({ path: path.join(dirname, ".env"), quiet: true });

const PORT = process.env.PORT || 8080;
const FRONTEND_DIR = path.join(dirname, "..", "frontend");

// DD-MM-YYYY
function formatDate(date) {
    const dd = String(date.getDate()).padStart(2, "0");
    const mm = String(date.getMonth() + 1).padStart(2, "0");
    return `${dd}-${mm}-${date.getFullYear()}`;
}

// Lit le fichier "date;lien" et renvoie le lien du jour
async function getDayAndLink(req, res) {
    const fileName = process.env.FILE_NAME;
    if (!fileName) {
        console.error("FILE_NAME not set in .env");
        return res.status(500).json({ error: "Server misconfigured" });
    }

    const date = formatDate(new Date());

    let content;
    try {
        content = await fs.readFile(path.resolve(__dirname, fileName), "utf8");
    } catch (err) {
        console.error(`Error opening file: ${err.message}`);
        return res.status(500).json({ error: "Unable to read links file" });
    }

    const links = new Map();
    for (const line of content.split(/\r?\n/)) {
        const parts = line.split(";");
        if (parts.length === 2) {
            links.set(parts[0], parts[1]);
        }
    }

    res.json({ link: links.get(date) ?? "", date });
}

const app = express();

app.use((req, res, next) => {
    const start = Date.now();
    res.on("finish", () => {
        console.log(`${req.method} ${req.originalUrl} ${res.statusCode} ${Date.now() - start}ms`);
    });
    next();
});

app.use(cors());

app.get("/api/get_day", getDayAndLink);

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
