/* global L */
(function () {
  "use strict";

  const CONFIG = {
    updateMs: 10000,
    maxTrackedAgeMs: 60000,
    fallbackCenter: [37.5665, 126.978], // Seoul
    fallbackZoom: 7,
    defaultZoom: 6,
    openskyUrl: "https://opensky-network.org/api/states/all",
    proxyCandidates: [
      "/api/opensky/states/all",
      "https://cors.isomorphic-git.org/https://opensky-network.org/api/states/all",
    ],
    mockAircraftCount: 120,
  };

  const ui = {
    count: document.getElementById("aircraftCount"),
    source: document.getElementById("dataSource"),
    liveToggle: document.getElementById("liveToggle"),
    statusBadge: document.getElementById("statusBadge"),
  };

  const state = {
    map: null,
    cluster: null,
    aircraft: new Map(),
    liveEnabled: true,
    fetchTimer: null,
    animFrame: null,
    lastTick: performance.now(),
    lastUpdateAt: 0,
    dataSource: "Unknown",
    userCenter: CONFIG.fallbackCenter,
    userZoom: CONFIG.fallbackZoom,
    requestInFlight: false,
    backoffUntil: 0,
  };

  function init() {
    setupMap();
    wireUI();
    resolveUserLocation().finally(() => {
      state.map.setView(state.userCenter, state.userZoom);
      startAnimationLoop();
      requestAndSchedule();
    });
  }

  function setupMap() {
    state.map = L.map("map", {
      zoomControl: true,
      worldCopyJump: true,
      preferCanvas: true,
    });

    L.tileLayer(
      "https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png",
      {
        maxZoom: 19,
        subdomains: "abcd",
        attribution:
          '&copy; <a href="https://www.openstreetmap.org/copyright">OSM</a> contributors &copy; CARTO',
      }
    ).addTo(state.map);

    state.cluster = L.markerClusterGroup({
      disableClusteringAtZoom: 8,
      removeOutsideVisibleBounds: true,
      spiderfyOnMaxZoom: false,
      maxClusterRadius: 45,
    });
    state.map.addLayer(state.cluster);
  }

  function wireUI() {
    ui.liveToggle.addEventListener("change", () => {
      state.liveEnabled = ui.liveToggle.checked;
      setLiveBadge(state.liveEnabled);

      if (state.liveEnabled) {
        requestAndSchedule(true);
      } else if (state.fetchTimer) {
        clearTimeout(state.fetchTimer);
        state.fetchTimer = null;
      }
    });
  }

  function setLiveBadge(isLive) {
    ui.statusBadge.textContent = isLive ? "LIVE" : "PAUSED";
    ui.statusBadge.classList.toggle("live", isLive);
    ui.statusBadge.classList.toggle("paused", !isLive);
  }

  function resolveUserLocation() {
    return new Promise((resolve) => {
      if (!navigator.geolocation) {
        resolve();
        return;
      }
      navigator.geolocation.getCurrentPosition(
        (position) => {
          state.userCenter = [
            position.coords.latitude,
            position.coords.longitude,
          ];
          state.userZoom = CONFIG.defaultZoom;
          resolve();
        },
        () => resolve(),
        {
          timeout: 5000,
          enableHighAccuracy: false,
          maximumAge: 300000,
        }
      );
    });
  }

  async function requestAndSchedule(forceNow) {
    if (!state.liveEnabled) return;

    const now = Date.now();
    if (!forceNow && now < state.backoffUntil) {
      scheduleNext(state.backoffUntil - now);
      return;
    }

    await fetchAndApply();
    scheduleNext(CONFIG.updateMs);
  }

  function scheduleNext(delay) {
    if (!state.liveEnabled) return;
    if (state.fetchTimer) clearTimeout(state.fetchTimer);
    state.fetchTimer = setTimeout(() => requestAndSchedule(false), delay);
  }

  async function fetchAndApply() {
    if (state.requestInFlight) return;
    state.requestInFlight = true;

    try {
      const result = await DataLayer.fetchStates();
      state.dataSource = result.source;
      ui.source.textContent = result.source;
      applyAircraftSnapshot(result.items);
      state.lastUpdateAt = Date.now();
    } catch (err) {
      console.error("Data fetch failed:", err);
      ui.source.textContent = "Mock (Fetch Error)";
      applyAircraftSnapshot(DataLayer.generateMockData(state.map.getCenter()));
      state.lastUpdateAt = Date.now();
    } finally {
      state.requestInFlight = false;
    }
  }

  function applyAircraftSnapshot(items) {
    const seen = new Set();
    const now = Date.now();

    for (const item of items) {
      if (!item.id || item.lat == null || item.lon == null) continue;
      seen.add(item.id);

      let track = state.aircraft.get(item.id);
      if (!track) {
        track = createTrackedAircraft(item);
        state.aircraft.set(item.id, track);
        state.cluster.addLayer(track.marker);
      } else {
        track.from = { lat: track.current.lat, lon: track.current.lon };
        track.to = { lat: item.lat, lon: item.lon };
        track.heading = item.heading;
        track.callsign = item.callsign;
        track.originCountry = item.originCountry;
        track.altitude = item.altitude;
        track.velocity = item.velocity;
        track.lastSeen = now;
        track.interpStart = performance.now();
        track.interpEnd = track.interpStart + CONFIG.updateMs;
        refreshMarkerVisual(track);
      }
    }

    // Remove stale tracks not present in snapshot after grace period.
    for (const [id, track] of state.aircraft.entries()) {
      if (!seen.has(id) && now - track.lastSeen > CONFIG.maxTrackedAgeMs) {
        state.cluster.removeLayer(track.marker);
        state.aircraft.delete(id);
      }
    }

    ui.count.textContent = String(state.aircraft.size);
  }

  function createTrackedAircraft(item) {
    const marker = L.marker([item.lat, item.lon], {
      icon: createPlaneDivIcon(item.heading),
      keyboard: false,
      riseOnHover: true,
    });

    const track = {
      marker,
      from: { lat: item.lat, lon: item.lon },
      to: { lat: item.lat, lon: item.lon },
      current: { lat: item.lat, lon: item.lon },
      heading: item.heading,
      callsign: item.callsign,
      originCountry: item.originCountry,
      altitude: item.altitude,
      velocity: item.velocity,
      lastSeen: Date.now(),
      interpStart: performance.now(),
      interpEnd: performance.now() + CONFIG.updateMs,
    };

    refreshMarkerVisual(track);
    return track;
  }

  function createPlaneDivIcon(heading) {
    const safeHeading = Number.isFinite(heading) ? heading : 0;
    const html = `
      <div class="aircraft-marker" style="transform: rotate(${safeHeading}deg);">
        <svg viewBox="0 0 24 24" aria-hidden="true">
          <path fill="#3cc4ff" d="M21 16v-2l-8-5V3.5a1.5 1.5 0 0 0-3 0V9L2 14v2l8-2.5V19l-2 1.5V22l4-1 4 1v-1.5L14 19v-5.5z"/>
        </svg>
      </div>`;
    return L.divIcon({
      html,
      className: "",
      iconSize: [16, 16],
      iconAnchor: [8, 8],
    });
  }

  function refreshMarkerVisual(track) {
    track.marker.setIcon(createPlaneDivIcon(track.heading));
    track.marker.bindTooltip(buildTooltip(track), {
      direction: "top",
      offset: [0, -8],
      sticky: true,
      opacity: 0.95,
    });
  }

  function buildTooltip(track) {
    const callsign = track.callsign || "N/A";
    const origin = track.originCountry || "Unknown";
    const altitude = formatNumber(track.altitude, "m");
    const velocity = formatNumber(track.velocity, "m/s");

    return [
      `<strong>${escapeHtml(callsign)}</strong>`,
      `Origin: ${escapeHtml(origin)}`,
      `Altitude: ${altitude}`,
      `Velocity: ${velocity}`,
    ].join("<br/>");
  }

  function formatNumber(value, unit) {
    if (!Number.isFinite(value)) return "N/A";
    return `${Math.round(value)} ${unit}`;
  }

  function escapeHtml(input) {
    return String(input)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#039;");
  }

  function startAnimationLoop() {
    function step(timestamp) {
      const dt = timestamp - state.lastTick;
      state.lastTick = timestamp;

      if (dt > 0 && state.aircraft.size > 0) {
        for (const track of state.aircraft.values()) {
          const duration = Math.max(1, track.interpEnd - track.interpStart);
          const t = clamp((timestamp - track.interpStart) / duration, 0, 1);
          const lat = lerp(track.from.lat, track.to.lat, t);
          const lon = lerp(track.from.lon, track.to.lon, t);
          track.current.lat = lat;
          track.current.lon = lon;
          track.marker.setLatLng([lat, lon]);
        }
      }

      state.animFrame = requestAnimationFrame(step);
    }
    state.animFrame = requestAnimationFrame(step);
  }

  function clamp(n, min, max) {
    return Math.max(min, Math.min(max, n));
  }

  function lerp(a, b, t) {
    return a + (b - a) * t;
  }

  const DataLayer = {
    async fetchStates() {
      const attempts = [
        { type: "direct", url: CONFIG.openskyUrl },
        ...CONFIG.proxyCandidates.map((url) => ({ type: "proxy", url })),
      ];

      let lastError = null;
      for (const attempt of attempts) {
        try {
          const response = await fetch(attempt.url, {
            method: "GET",
            headers: { Accept: "application/json" },
          });

          if (response.status === 429) {
            // Rate-limit backoff: skip immediate retries and use mock until cooldown.
            state.backoffUntil = Date.now() + 30000;
            ui.source.textContent = "Rate Limited (Mock)";
            return {
              source: "Mock (Rate Limited)",
              items: this.generateMockData(state.map.getCenter()),
            };
          }

          if (!response.ok) {
            throw new Error(`HTTP ${response.status}`);
          }

          const payload = await response.json();
          const items = this.normalizeStates(payload && payload.states);
          return {
            source: attempt.type === "direct" ? "OpenSky Direct" : "Proxy",
            items,
          };
        } catch (err) {
          lastError = err;
        }
      }

      if (lastError) {
        console.warn("OpenSky unavailable, using mock:", lastError);
      }
      return {
        source: "Mock (CORS/Network)",
        items: this.generateMockData(state.map.getCenter()),
      };
    },

    normalizeStates(states) {
      if (!Array.isArray(states)) return [];
      const out = [];
      for (const row of states) {
        if (!Array.isArray(row)) continue;
        const icao24 = safeStr(row[0]);
        const callsign = safeStr(row[1]) || "N/A";
        const originCountry = safeStr(row[2]) || "Unknown";
        const lon = safeNum(row[5]);
        const lat = safeNum(row[6]);
        const altitude = safeNum(row[7]);
        const velocity = safeNum(row[9]);
        const heading = safeNum(row[10]);

        out.push({
          id: icao24,
          callsign,
          originCountry,
          lon,
          lat,
          altitude,
          velocity,
          heading,
        });
      }
      return out;
    },

    generateMockData(center) {
      const now = Date.now();
      const list = [];
      const cLat = safeNum(center.lat) ?? CONFIG.fallbackCenter[0];
      const cLon = safeNum(center.lng) ?? CONFIG.fallbackCenter[1];

      for (let i = 0; i < CONFIG.mockAircraftCount; i += 1) {
        const angle = (i / CONFIG.mockAircraftCount) * Math.PI * 2;
        const radius = 25 + Math.random() * 35;
        const lat = cLat + Math.cos(angle) * (radius / 111);
        const lon = cLon + Math.sin(angle) * (radius / 111);
        list.push({
          id: `MOCK${i.toString().padStart(4, "0")}`,
          callsign: `SIM${1000 + i}`,
          originCountry: "Simulation",
          lat,
          lon,
          altitude: 4000 + ((i * 93) % 9000),
          velocity: 120 + ((i * 7) % 160),
          heading: (now / 80 + i * 13) % 360,
        });
      }
      return list;
    },
  };

  function safeNum(value) {
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }

  function safeStr(value) {
    return typeof value === "string" ? value.trim() : "";
  }

  init();
})();
