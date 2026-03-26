/**
 * Optional local proxy for OpenSky to avoid browser CORS restrictions.
 *
 * Usage:
 * 1) npm init -y
 * 2) npm i express node-fetch@2
 * 3) node proxy-server.js
 *
 * Then app.js can call: /api/opensky/states/all
 */
const express = require("express");
const fetch = require("node-fetch");

const app = express();
const PORT = process.env.PORT || 3000;
const OPEN_SKY_URL = "https://opensky-network.org/api/states/all";

app.get("/api/opensky/states/all", async (_req, res) => {
  try {
    const upstream = await fetch(OPEN_SKY_URL, {
      headers: { Accept: "application/json" },
    });

    const body = await upstream.text();
    res.status(upstream.status);
    res.set("Content-Type", upstream.headers.get("content-type") || "application/json");
    res.set("Access-Control-Allow-Origin", "*");
    res.send(body);
  } catch (error) {
    res.status(502).json({
      error: "Failed to fetch from OpenSky",
      detail: error.message,
    });
  }
});

app.listen(PORT, () => {
  console.log(`OpenSky proxy running at http://localhost:${PORT}`);
});
