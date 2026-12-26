/* The world map: every node with a position, from every instance that
   answers, clustered, coloured by channel as Meshview colours them, or, a
   MeshCore node from a Meshview Core, by its type as Meshview Core colours
   them, and filtered by how recently it was heard, country, instance, and
   channel or type.

   Node names and everything else from the meshes are escaped before they
   reach the page: they are whatever their owners typed. */
(() => {
    "use strict";

    // Meshview's colours for the channels the official presets name, compared
    // without case, spaces, hyphens or underscores. Any other channel is grey.
    const PRESET_COLOURS = {
        longslow: "#133a6c", longfast: "#245ea8", longmod: "#617dd1", longturbo: "#1f96d6",
        mediumslow: "#0b5a5f", mediumfast: "#12858b", mediumturbo: "#1aa39c",
        shortslow: "#9c4506", shortfast: "#e07012", shortturbo: "#f29a3f",
        narrowslow: "#4b2a8a", narrowfast: "#7a4cc8",
        liteslow: "#8a1d51", litefast: "#cf3d7e",
        tinyslow: "#765800", tinyfast: "#b38600",
    };
    const OTHER = "other";
    const OTHER_COLOUR = "#6e6e6e";
    const DAY_CHOICES = [1, 3, 7, 14, 30];

    // Meshview Core's colours for MeshCore's node types, and their names.
    const CORE_TYPE_COLOURS = {
        repeater: "#c2410c", chat: "#0d9488", room: "#7c3aed", sensor: "#ca8a04", "": "#64748b",
    };
    const coreTypeName = type => ({
        repeater: MeshI18n.t("Repeater"), chat: MeshI18n.t("Companion"),
        room: MeshI18n.t("Room server"), sensor: MeshI18n.t("Sensor"),
    })[type] || MeshI18n.t("Unknown type");
    const CORE = "core:";

    const presetOf = channel => {
        const key = String(channel || "").toLowerCase().replace(/[\s_-]+/g, "");
        return Object.hasOwn(PRESET_COLOURS, key) ? key : OTHER;
    };
    // The group a node is filtered and coloured by: a Meshtastic node's
    // channel preset, a MeshCore node's type.
    const isCore = node => node.network === "meshcore";
    const groupOf = node => isCore(node) ? CORE + (node.node_type || "") : presetOf(node.channel);
    const colourOf = group => group.startsWith(CORE)
        ? CORE_TYPE_COLOURS[group.slice(CORE.length)] || CORE_TYPE_COLOURS[""]
        : PRESET_COLOURS[group] || OTHER_COLOUR;

    // A small, steady offset per node, so that nodes at one spot (two
    // instances hearing the same node, or a node and its neighbour on one
    // roof) can be told apart. As Meshview does.
    function hashToUnit(text) {
        let h = 2166136261;
        for (let i = 0; i < text.length; i++) {
            h ^= text.charCodeAt(i);
            h = Math.imul(h, 16777619);
        }
        return (h >>> 0) / 0xffffffff;
    }
    function jitter(lat, lon, key) {
        const metres = 15;
        const angle = hashToUnit(key) * Math.PI * 2;
        const r = metres * (0.3 + 0.7 * hashToUnit(`r:${key}`));
        const dLat = (r * Math.cos(angle)) / 111320;
        const dLon = (r * Math.sin(angle)) / (111320 * Math.cos(lat * Math.PI / 180));
        return [lat + dLat, lon + dLon];
    }

    // The page brings the names where the browser may have none: Chrome has no
    // Galician.
    const regionNames = (() => {
        try {
            return Intl.DisplayNames.supportedLocalesOf([MeshI18n.language]).length
                ? new Intl.DisplayNames([MeshI18n.language], {type: "region"}) : null;
        } catch { return null; }
    })();
    const countryName = code => regionNames?.of(code) || window.meshCountries?.[code] || code;
    const hostOf = url => { try { return new URL(url).host + new URL(url).pathname.replace(/\/$/, ""); } catch { return url; } };

    // The state of the page.
    const params = new URLSearchParams(location.search);
    const daysSelect = document.getElementById("filter-days");
    const countrySelect = document.getElementById("filter-country");
    const instanceSelect = document.getElementById("filter-instance");
    const networkSelect = document.getElementById("filter-network");
    const networkTabs = document.getElementById("network-tabs");
    const channelBox = document.getElementById("channel-filters");
    const channelPanel = document.getElementById("filter-container");
    const status = document.getElementById("map-status");
    const hiddenChannels = new Set();
    // The network whose pills the bar shows, when there are nodes of both.
    let shownNetwork = "meshtastic";
    const NETWORKS = ["meshtastic", "meshcore"];
    const networkOf = node => isCore(node) ? "meshcore" : "meshtastic";
    const networkName = network => network === "meshcore" ? "MeshCore" : "Meshtastic";
    let instances = new Map();
    let nodes = [];
    let markers = [];

    // The map.
    const map = L.map("map", {preferCanvas: true, zoomSnap: 0.5, worldCopyJump: true}).setView([25, 0], 2);

    // Two looks for the map, both OpenStreetMap's tiles: as they are, and in
    // grey, without the greens and blues of the land and the sea, against
    // which the nodes' colours stand out. The grey is a filter on the tiles
    // (see planet.css), so both share the tiles the browser has.
    const STYLE_KEY = "meshview-planet-map-style";
    const tiles = () => L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
        maxZoom: 19,
        attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
    });
    const standard = tiles();
    const grey = tiles();
    let style = "standard";
    try { if (localStorage.getItem(STYLE_KEY) === "grey") style = "grey"; } catch {}
    (style === "grey" ? grey : standard).addTo(map);
    map.getContainer().classList.toggle("is-grey", style === "grey");
    const layers = L.control.layers({
        [MeshI18n.t("Standard map")]: standard,
        [MeshI18n.t("Grey map")]: grey,
    }, null, {position: "topright"}).addTo(map);
    // Opened by a click (or Enter) only, not by passing the mouse over it;
    // a click on the map, or choosing a style, closes it.
    L.DomEvent.off(layers.getContainer(), {
        mouseenter: layers._expandSafely,
        mouseleave: layers.collapse,
    }, layers);
    map.on("baselayerchange", event => {
        layers.collapse();
        const isGrey = event.layer === grey;
        map.getContainer().classList.toggle("is-grey", isGrey);
        try { localStorage.setItem(STYLE_KEY, isGrey ? "grey" : "standard"); } catch {}
    });

    // The map's credit, in the footer while it shows (map.html).
    document.getElementById("footer-attribution").innerHTML =
        '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a> contributors';
    map.attributionControl.setPrefix(false);

    // The map's tools, under the layer picker: fit the nodes shown, full
    // screen, and copy a link to this view, with its filters.
    const ICONS = {
        fit: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 8v-2a2 2 0 0 1 2 -2h2M4 16v2a2 2 0 0 0 2 2h2M16 4h2a2 2 0 0 1 2 2v2M16 20h2a2 2 0 0 0 2 -2v-2M8 11a3 3 0 1 0 6 0a3 3 0 0 0 -6 0M16 16l-2.5 -2.5"/></svg>',
        link: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 15l6 -6M11 6l.463 -.536a5 5 0 0 1 7.071 7.072l-.534 .464M13 18l-.397 .534a5.068 5.068 0 0 1 -7.127 0a4.972 4.972 0 0 1 0 -7.071l.524 -.463"/></svg>',
        enter: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M16 4h4v4M14 10l6 -6M8 20h-4v-4M4 20l6 -6M16 20h4v-4M14 14l6 6M8 4h-4v4M4 4l6 6"/></svg>',
        exit: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 9h4v-4M3 3l6 6M5 15h4v4M3 21l6 -6M19 9h-4v-4M15 9l6 -6M19 15h-4v4M15 15l6 6"/></svg>',
        copied: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12l5 5l10 -10"/></svg>',
    };
    const Tools = L.Control.extend({
        options: {position: "topright"},
        onAdd() {
            const bar = L.DomUtil.create("div", "leaflet-bar planet-map-tools");
            const button = (icon, label, action) => {
                const element = L.DomUtil.create("button", "", bar);
                element.type = "button";
                element.title = label;
                element.setAttribute("aria-label", label);
                element.innerHTML = ICONS[icon];
                L.DomEvent.on(element, "click", () => action(element));
                return element;
            };
            button("fit", MeshI18n.t("Fit the nodes shown"), () => fitShown());
            kioskButton = button("enter", MeshI18n.t("Full screen"), () => toggleKiosk());
            kioskButton.id = "kiosk-button";
            button("link", MeshI18n.t("Copy a link to this view"), async element => {
                saveState();
                try {
                    await navigator.clipboard.writeText(location.href);
                    element.classList.add("is-copied");
                    element.innerHTML = ICONS.copied;
                    setTimeout(() => {
                        element.classList.remove("is-copied");
                        element.innerHTML = ICONS.link;
                    }, 1600);
                } catch {
                    window.prompt(MeshI18n.t("Copy a link to this view"), location.href);
                }
            });
            bar.lastElementChild.id = "share-button";
            L.DomEvent.disableClickPropagation(bar);
            return bar;
        },
    });
    let kioskButton = null;
    new Tools().addTo(map);

    // Full screen: the page turns into its kiosk mode where it is, the browser
    // fills the screen with it, and leaving the browser's full screen (Esc)
    // leaves both. Loaded as a kiosk (?kiosk), only the browser's full screen
    // comes and goes. Without that (iPhones), kiosk mode alone. As Meshview.
    const root = document.documentElement;
    const loadedAsKiosk = root.classList.contains("mesh-kiosk");
    const kioskOn = () => loadedAsKiosk ? Boolean(document.fullscreenElement) : root.classList.contains("mesh-kiosk");
    function syncKiosk() {
        const on = kioskOn();
        const label = on ? MeshI18n.t("Exit full screen") : MeshI18n.t("Full screen");
        kioskButton.title = label;
        kioskButton.setAttribute("aria-label", label);
        kioskButton.setAttribute("aria-pressed", String(on));
        kioskButton.innerHTML = on ? ICONS.exit : ICONS.enter;
        setTimeout(() => map.invalidateSize(), 50);
    }
    function setKiosk(on) {
        if (!loadedAsKiosk) root.classList.toggle("mesh-kiosk", on);
        syncKiosk();
    }
    function toggleKiosk() {
        if (!kioskOn()) {
            setKiosk(true);
            root.requestFullscreen?.().catch(() => {});
        } else {
            if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
            setKiosk(false);
        }
    }
    document.addEventListener("fullscreenchange", () => {
        if (!document.fullscreenElement) setKiosk(false); else syncKiosk();
    });
    syncKiosk();

    const clusters = L.markerClusterGroup({
        chunkedLoading: true,
        maxClusterRadius: 45,
        disableClusteringAtZoom: 11,
        spiderfyOnMaxZoom: false,
        showCoverageOnHover: false,
        iconCreateFunction(cluster) {
            const count = cluster.getChildCount();
            const size = count < 10 ? 30 : count < 100 ? 36 : count < 1000 ? 44 : 52;
            return L.divIcon({
                html: `<span>${escapeHtml(formatNumber(count))}</span>`,
                className: "planet-cluster",
                iconSize: L.point(size, size),
            });
        },
    });
    map.addLayer(clusters);
    // For the browser's console, and for tests that drive the page.
    window.meshPlanet = {map, clusters};

    // A node's popup, laid out as Meshview's: its short name on top, linked
    // to its page on its instance, its long name under it, its id, its
    // facts, leaving out those it has none for, and at the foot its instance,
    // by its address, as several can share an area; the area on hover.
    function popup(node) {
        if (isCore(node)) return corePopup(node);
        const instance = instances.get(node.instance_url);
        const id = node.node_id;
        const hex = `!${Number(id).toString(16).padStart(8, "0")}`;
        const unnamed = MeshI18n.t("Node {id}", {id});
        const short = node.short_name || "";
        const long = node.long_name && node.long_name !== short ? node.long_name : "";
        const page = `${node.instance_url}/node/${encodeURIComponent(id)}`;
        const area = instance ? instance.area[MeshI18n.language] || instance.area.en : "";
        const facts = [
            [MeshI18n.t("Channel"), node.channel],
            [MeshI18n.t("Hardware"), node.hw_model],
            [MeshI18n.t("Firmware"), node.firmware],
            [MeshI18n.t("MQTT gateway"), node.is_mqtt_gateway ? MeshI18n.t("Yes") : null],
            [MeshI18n.t("First seen"), node.first_seen_us ? formatMoment(node.first_seen_us / 1e6) : null],
            [MeshI18n.t("Last seen"), node.last_seen_us ? formatMoment(node.last_seen_us / 1e6) : null],
        ].filter(([, value]) => value)
            .map(([label, value, html]) => `<dt>${escapeHtml(label)}</dt><dd>${html ? value : escapeHtml(value)}</dd>`)
            .join("");
        const meta = [node.role, `${unnamed} (${hex})`].filter(Boolean).join(" · ");
        return `<div class="node-popup">
            <a class="node-popup-short" href="${escapeHtml(page)}" target="_blank" rel="noopener">${escapeHtml(short || long || unnamed)}</a>
            ${short && long ? `<div class="node-popup-name">${escapeHtml(long)}</div>` : ""}
            <p class="node-popup-meta">${escapeHtml(meta)}</p>
            <dl class="node-popup-facts">${facts}</dl>
            <a class="node-popup-instance" href="${escapeHtml(node.instance_url)}/map" target="_blank" rel="noopener" title="${escapeHtml(area)}">${escapeHtml(hostOf(node.instance_url))}</a>
        </div>`;
    }

    // A MeshCore node's: its name, linked to its page on its instance, its
    // type and the start of its key, and the same foot.
    function corePopup(node) {
        const instance = instances.get(node.instance_url);
        const short = node.id.slice(0, 8);
        const name = node.long_name || short;
        const page = `${node.instance_url}/node/${encodeURIComponent(node.id)}`;
        const area = instance ? instance.area[MeshI18n.language] || instance.area.en : "";
        const facts = [
            [MeshI18n.t("Observer"), node.is_mqtt_gateway ? MeshI18n.t("Yes") : null],
            [MeshI18n.t("First seen"), node.first_seen_us ? formatMoment(node.first_seen_us / 1e6) : null],
            [MeshI18n.t("Last seen"), node.last_seen_us ? formatMoment(node.last_seen_us / 1e6) : null],
        ].filter(([, value]) => value)
            .map(([label, value]) => `<dt>${escapeHtml(label)}</dt><dd>${escapeHtml(value)}</dd>`)
            .join("");
        const type = coreTypeName(node.node_type);
        const meta = `MeshCore · ${type} · ${short}`;
        return `<div class="node-popup">
            <a class="node-popup-short" href="${escapeHtml(page)}" target="_blank" rel="noopener">${escapeHtml(name)}</a>
            <p class="node-popup-meta">${escapeHtml(meta)}</p>
            <dl class="node-popup-facts">${facts}</dl>
            <a class="node-popup-instance" href="${escapeHtml(node.instance_url)}/map" target="_blank" rel="noopener" title="${escapeHtml(area)}">${escapeHtml(hostOf(node.instance_url))}</a>
        </div>`;
    }

    function selectedFilters() {
        return {
            country: countrySelect.value,
            instance: instanceSelect.value,
            network: networkSelect.value,
        };
    }

    // Whether a node passes the country and instance filters; the channels
    // are counted after these, so that their counts say what each would add.
    function inScope(node, {country, instance, network}) {
        if (network && networkOf(node) !== network) return false;
        if (instance && node.instance_url !== instance) return false;
        if (country && instances.get(node.instance_url)?.country !== country) return false;
        return true;
    }

    function apply({fit = false} = {}) {
        const filters = selectedFilters();
        const scoped = nodes.filter(node => inScope(node, filters));
        const shown = [];
        const sources = new Set();
        let mapped = 0;
        let heard = 0;
        for (const node of scoped) {
            if (hiddenChannels.has(groupOf(node))) continue;
            heard++;
            sources.add(node.instance_url);
            if (node.marker) {
                mapped++;
                shown.push(node.marker);
            }
        }
        clusters.clearLayers();
        clusters.addLayers(shown);
        document.getElementById("metric-instances").textContent = formatNumber(sources.size);
        document.getElementById("metric-countries").textContent = formatNumber(
            new Set([...sources].map(url => instances.get(url)?.country).filter(Boolean)).size);
        document.getElementById("metric-nodes").textContent = formatNumber(heard);
        document.getElementById("metric-mapped").textContent = formatNumber(mapped);
        document.getElementById("summary-mapped").textContent = formatNumber(mapped);
        renderChannels(scoped);
        shownMarkers = shown;
        if (fit) fitShown();
        saveState();
    }

    // The nodes shown, all in view; none, the world.
    let shownMarkers = [];
    function fitShown() {
        if (shownMarkers.length) {
            map.fitBounds(L.latLngBounds(shownMarkers.map(marker => marker.getLatLng())), {padding: [30, 30], maxZoom: 11});
        } else {
            map.setView([25, 0], 2);
        }
    }

    function renderChannels(scoped) {
        const counts = new Map();
        const names = new Map();
        // The nodes on the map of each network, for its tab; the pills are
        // those of the network shown, or of the one there is.
        const perNetwork = new Map();
        for (const node of scoped) {
            if (node.marker) perNetwork.set(networkOf(node), (perNetwork.get(networkOf(node)) || 0) + 1);
        }
        const present = NETWORKS.filter(network => perNetwork.has(network));
        if (!present.includes(shownNetwork) && present.length) shownNetwork = present[0];
        renderNetworkTabs(present, perNetwork);
        for (const node of scoped) {
            if (!node.marker || networkOf(node) !== shownNetwork) continue;
            const group = groupOf(node);
            counts.set(group, (counts.get(group) || 0) + 1);
            if (group.startsWith(CORE)) {
                names.set(group, coreTypeName(group.slice(CORE.length)));
            } else if (group !== OTHER && !names.has(group)) {
                names.set(group, node.channel);
            }
        }
        // Meshtastic's channels first, the most nodes first and the others
        // last; then MeshCore's types, the same way.
        const rank = group => group.startsWith(CORE) ? 2 : group === OTHER ? 1 : 0;
        const groups = [...counts.keys()].sort((a, b) =>
            rank(a) - rank(b) || counts.get(b) - counts.get(a));
        channelPanel.hidden = groups.length === 0;
        channelBox.replaceChildren(...groups.map(group => {
            const label = document.createElement("label");
            label.className = "map-filter";
            label.style.setProperty("--chip-color", colourOf(group));
            const input = document.createElement("input");
            input.type = "checkbox";
            input.checked = !hiddenChannels.has(group);
            input.addEventListener("change", () => {
                if (input.checked) hiddenChannels.delete(group); else hiddenChannels.add(group);
                apply();
            });
            const dot = document.createElement("span");
            dot.className = "map-filter-dot";
            const text = document.createElement("span");
            text.textContent = group === OTHER ? MeshI18n.t("Other channels") : names.get(group);
            const count = document.createElement("small");
            count.textContent = formatNumber(counts.get(group));
            label.append(input, dot, text, count);
            return label;
        }));
        fitChips();
    }

    // The pills of one row, the most nodes first, and the rest behind a pill
    // that shows them, so that the bar never takes more than a row of the
    // map whatever the channels; shown, a pill to fold them again. Those
    // folded away filter as before.
    let allChips = false;
    const moreChip = document.createElement("button");
    moreChip.type = "button";
    moreChip.className = "map-filter map-filter-more";
    moreChip.addEventListener("click", () => {
        allChips = !allChips;
        fitChips();
    });
    function fitChips() {
        const chips = [...channelBox.querySelectorAll("label.map-filter")];
        chips.forEach(chip => { chip.hidden = false; });
        moreChip.remove();
        if (chips.length < 2 || channelPanel.classList.contains("is-folded")) return;
        const row = chips[0].offsetTop;
        if (allChips) {
            moreChip.title = "";
            if (chips.at(-1).offsetTop === row) return;
            moreChip.textContent = MeshI18n.t("Fewer");
            channelBox.append(moreChip);
            return;
        }
        moreChip.title = "";
        if (chips.at(-1).offsetTop === row) return;
        channelBox.append(moreChip);
        let hidden = 0;
        for (let i = chips.length - 1; i > 0; i--) {
            chips[i].hidden = true;
            hidden++;
            moreChip.textContent = MeshI18n.t("+{count} more", {count: formatNumber(hidden)});
            if (moreChip.offsetTop === row) break;
        }
        // Which they are, on hover.
        moreChip.title = chips.filter(chip => chip.hidden)
            .map(chip => chip.querySelector("span:not(.map-filter-dot)").textContent).join(", ");
    }
    new ResizeObserver(() => fitChips()).observe(document.getElementById("map"));

    // A tab for each network, only when both have nodes on the map.
    function renderNetworkTabs(present, perNetwork) {
        networkTabs.hidden = present.length < 2;
        if (networkTabs.hidden) return;
        networkTabs.replaceChildren(...present.map(network => {
            const tab = document.createElement("button");
            tab.type = "button";
            tab.className = "map-network-tab";
            tab.setAttribute("role", "tab");
            tab.setAttribute("aria-selected", String(network === shownNetwork));
            const name = document.createElement("span");
            name.textContent = networkName(network);
            const count = document.createElement("small");
            count.textContent = formatNumber(perNetwork.get(network));
            tab.append(name, count);
            tab.addEventListener("click", () => {
                shownNetwork = network;
                apply();
            });
            return tab;
        }));
    }

    function fillSelects() {
        const online = [...instances.values()].filter(instance => instance.status === "online");
        const keep = (select, value) => {
            if ([...select.options].some(option => option.value === value)) select.value = value;
        };
        const countries = [...new Set(online.map(instance => instance.country))]
            .map(code => [code, countryName(code)])
            .sort((a, b) => a[1].localeCompare(b[1], MeshI18n.locale));
        countrySelect.replaceChildren(countrySelect.options[0], ...countries.map(([code, name]) => new Option(name, code)));
        keep(countrySelect, params.get("country") || "");
        // The network to choose from only when instances of both are online.
        const networks = new Set(online.map(instance => instance.network || "meshtastic"));
        document.querySelectorAll(".network-filter").forEach(el => { el.hidden = networks.size < 2; });
        keep(networkSelect, networks.size < 2 ? "" : params.get("network") || "");
        if (networkSelect.value) shownNetwork = networkSelect.value;
        fillInstances();
        keep(instanceSelect, params.get("instance") || "");
    }

    function fillInstances() {
        const country = countrySelect.value;
        const network = networkSelect.value;
        const current = instanceSelect.value;
        const choices = [...instances.values()]
            .filter(instance => instance.status === "online" && (!country || instance.country === country)
                && (!network || (instance.network || "meshtastic") === network))
            .map(instance => [instance.url, `${instance.area[MeshI18n.language] || instance.area.en} · ${hostOf(instance.url)}`])
            .sort((a, b) => a[1].localeCompare(b[1], MeshI18n.locale));
        instanceSelect.replaceChildren(instanceSelect.options[0], ...choices.map(([url, name]) => new Option(name, url)));
        if (choices.some(([url]) => url === current)) instanceSelect.value = current;
    }

    function saveState() {
        const url = new URL(location.href);
        const set = (key, value, fallback) => {
            if (value && value !== fallback) url.searchParams.set(key, value); else url.searchParams.delete(key);
        };
        set("days", daysSelect.value, daysSelect.dataset.default);
        set("country", countrySelect.value, "");
        set("instance", instanceSelect.value, "");
        set("network", networkSelect.value, "");
        url.searchParams.delete("full");
        url.searchParams.delete("lang");
        history.replaceState(null, "", url.pathname + url.search + url.hash);
    }

    function fillDays() {
        const fallback = Number(daysSelect.dataset.default) || 14;
        const asked = Number(params.get("days"));
        const choices = [...new Set([...DAY_CHOICES, fallback])].sort((a, b) => a - b);
        daysSelect.replaceChildren(...choices.map(days => new Option(
            days === 1 ? MeshI18n.t("1 day") : MeshI18n.t("{days} days", {days}), String(days))));
        daysSelect.value = String(choices.includes(asked) ? asked : fallback);
    }

    async function getJson(url) {
        const response = await fetch(url);
        if (!response.ok) throw new Error(`${url}: ${response.status}`);
        return response.json();
    }

    async function load({fit = false} = {}) {
        status.hidden = false;
        status.classList.remove("is-error");
        status.classList.add("is-loading");
        status.textContent = MeshI18n.t("Loading nodes…");
        try {
            // The filters as soon as the instances are known, without waiting
            // for the nodes, much the larger: the network's row, shown only
            // when both are there, comes then, not with the map.
            const [, answer] = await Promise.all([
                getJson("/api/v1/instances").then(listed => {
                    instances = new Map(listed.instances.map(instance => [instance.url, instance]));
                    fillSelects();
                }),
                getJson(`/api/v1/nodes?days_active=${encodeURIComponent(daysSelect.value)}`),
            ]);
            nodes = answer.nodes;
            for (const node of nodes) {
                if (node.lat == null || node.lon == null) continue;
                const colour = colourOf(groupOf(node));
                const position = jitter(node.lat, node.lon, `${node.instance_url}:${node.id}`);
                node.marker = L.circleMarker(position, {
                    radius: 6, weight: 1.5, color: "#ffffff", fillColor: colour, fillOpacity: 0.95,
                }).bindPopup(() => popup(node), {closeButton: false, maxWidth: 340});
            }
            status.hidden = true;
            apply({fit});
        } catch (error) {
            console.error(error);
            status.classList.replace("is-loading", "is-error");
            status.textContent = MeshI18n.t("The nodes could not be loaded. Try again in a while.");
        }
    }

    fillDays();
    // On a phone the figures and the channels start folded, and what is done
    // there is not kept: unfolded, they cover much of so small a map.
    const phone = window.matchMedia("(max-width:700px)").matches;
    if (phone) document.getElementById("planet-summary").open = false;
    (() => {
        const KEY = "meshview-planet-channels-folded";
        const toggle = document.getElementById("map-legend-toggle");
        const set = folded => {
            channelPanel.classList.toggle("is-folded", folded);
            toggle.setAttribute("aria-expanded", String(!folded));
            const label = folded ? MeshI18n.t("Show the channels") : MeshI18n.t("Hide the channels");
            toggle.title = label;
            toggle.setAttribute("aria-label", label);
        };
        let folded = phone;
        if (!phone) {
            try { folded = localStorage.getItem(KEY) === "1"; } catch {}
        }
        set(folded);
        toggle.addEventListener("click", () => {
            folded = !folded;
            set(folded);
            fitChips();
            if (phone) return;
            try { folded ? localStorage.setItem(KEY, "1") : localStorage.removeItem(KEY); } catch {}
        });
    })();
    daysSelect.addEventListener("change", () => load());
    countrySelect.addEventListener("change", () => {
        fillInstances();
        apply({fit: true});
    });
    instanceSelect.addEventListener("change", () => apply({fit: true}));
    networkSelect.addEventListener("change", () => {
        if (networkSelect.value) shownNetwork = networkSelect.value;
        fillInstances();
        apply({fit: true});
    });
    load({fit: Boolean(params.get("country") || params.get("instance") || params.get("network"))});
})();
