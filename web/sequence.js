const safeRate = rate => rate > 2 && Math.abs(rate - Math.round(rate)) < 0.00001 ? Math.round(rate) - 0.01 : rate;
const trackName = t => t.label + " · " + t.id;
const actions = {
    prop: { spawn: "Criar", attach: "Anexar", detach: "Soltar", throw: "Arremessar", remove: "Remover" },
    fx: { start: "Iniciar FX", stop: "Parar FX" },
};
// Bank/effect pairs checked against the extracted GTA V particle dictionaries.
const particlePresets = [
    ["Moscas", "core", "ent_amb_fly_swarm", true],
    ["Enxame de insetos", "core", "ent_amb_insect_swarm", true],
    ["Lixo espalhado", "core", "ent_sht_rubbish", false],
    ["Folhas e lixo ao vento", "core", "ent_amb_wind_litter_dust", true],
    ["Fogueira", "core", "ent_amb_beach_campfire", true],
    ["Flash de câmera", "scr_rcpaparazzo1", "scr_rcpap1_camera", false],
    ["Respingos de água", "core", "water_splash_obj_in", false],
    ["Goteira", "core", "ent_amb_water_roof_drips", true],
    ["Fumaça", "core", "ent_amb_smoke_factory", true],
    ["Poeira", "core", "ent_dst_dust", false],
    ["Faíscas", "core", "ent_sht_electrical_box", false],
    ["Fogos de artifício", "scr_indep_fireworks", "scr_indep_firework_starburst", false],
];
const particleTriggers = [
    ["launch", "No arremesso · sem esperar contato"], ["ground", "Ao tocar no chão"],
    ["wall", "Ao tocar na parede"], ["any", "Ao tocar no chão ou na parede"],
];
const hasBlocks = track => track.anchor !== "none";
const usesTriggerWindow = track => track.propTrigger || track.anchor === "impact";
const zero = () => ({ x: 0, y: 0, z: 0 });
const copy = value => JSON.parse(JSON.stringify(value));
const clamp = (n, min, max) => Math.max(min, Math.min(max, n));
const round = n => Math.round(n * 1000) / 1000;
const get = id => document.getElementById(id);

const glyphs = { play: "▶", pause: "Ⅱ", stop: "■" };

export function setIcon(button, icon, label) {
    button.classList.add("compact-icon");
    button.textContent = glyphs[icon];
    button.title = label;
    button.setAttribute("aria-label", label);
    return button;
}

function list(value) {
    if (Array.isArray(value)) return value.filter(Boolean);
    if (!value || typeof value !== "object") return [];
    return Object.keys(value).filter(key => /^\d+$/.test(key)).sort((a, b) => Number(a) - Number(b))
        .map(key => value[key]).filter(Boolean);
}

function node(tag, text, className) {
    const out = document.createElement(tag);
    out.textContent = text || "";
    if (className) out.className = className;
    return out;
}

function button(text, click) {
    const out = node("button", text);
    out.type = "button";
    out.onclick = click;
    return out;
}

// Field kinds: a numeric range, a list of [value, label], a checkbox, or text.
function field(parent, label, value, change, options) {
    const wrap = node("label", label, "field");
    const select = Array.isArray(options) && Array.isArray(options[0]);
    const input = node(select ? "select" : "input");
    if (select) {
        for (const [id, title] of options) {
            const row = node("option", title);
            row.value = id;
            input.append(row);
        }
    } else if (Array.isArray(options)) {
        input.type = "number";
        input.min = options[0];
        input.max = options[1];
        input.step = options[2] ?? "any";
    } else if (options === "check") {
        input.type = "checkbox";
        input.checked = Boolean(value);
    }
    if (input.type !== "checkbox") input.value = value ?? "";
    input.onchange = () => {
        if (input.type === "number" && (!Number.isFinite(input.valueAsNumber) || !input.checkValidity())) {
            input.value = value;
            return;
        }
        change(input.type === "number" ? input.valueAsNumber : input.type === "checkbox" ? input.checked : input.value);
    };
    wrap.append(input);
    parent.append(wrap);
    return input;
}

export function createSequenceEditor(hooks) {
    const panel = get("sequenceEditor"), lanes = get("sequenceLanes"), inspector = get("sequenceInspector");
    const settings = get("sequenceSettings"), status = get("sequenceStatus");
    let data, selected, selectedEvent, nextId = 0;
    let duration = 0, cursor = 0, sceneCursor = 0, insertAtCursor = false, clipSelection;
    let clipQueue = Promise.resolve(), generation = 0;
    let playing = false, paused = false;
    const editorLinks = new Map();
    const lastTimedPosition = new WeakMap();
    const actionsPane = get("actionsPane");
    const app = panel.closest(".app");

    const isScene = () => data?.version === 2;
    const clipEnd = () => Math.max(0.02, ...data.clips.map(clip => clip.at + clip.length));
    let rowCount = 1, activeRow = 1, selectedScene = null, viewFloor = 0;
    // O espaço livre à direita não faz parte do tempo exportado.
    const maxTime = 86400;
    function sceneEnd() {
        let end = clipEnd();
        for (const item of data.scenes || []) end = Math.max(end, item.finish);
        for (const track of data.tracks) {
            for (const e of track.events) {
                if (e.windowFinish != null) end = Math.max(end, e.windowFinish);
                if (e.trigger === "time") end = Math.max(end, e.finish ?? e.time);
            }
            for (const b of track.blocks || []) end = Math.max(end, b.followEnd ? b.start + 0.02 : b.finish);
        }
        return end;
    }
    const viewEnd = () => {
        const end = sceneEnd();
        return Math.min(maxTime, Math.max(5, end + Math.max(2, end / 4), viewFloor) / Math.min(1, Number(get("timelineZoom").value)));
    };
    const blockEnd = block => block.followEnd ? sceneEnd() : block.finish;

    function showStatus(text, error = false) {
        status.textContent = text;
        status.classList.toggle("is-error", error);
    }

    function updateClock(phase, seconds) {
        duration = seconds;
        cursor = phase * seconds;
        if (isScene()) {
            get("sequenceDuration").textContent = "Roteiro " + sceneEnd().toFixed(2) + " s · Cursor " + sceneCursor.toFixed(2) + " s";
            lanes.style.setProperty("--sequence-cursor", clamp(sceneCursor / viewEnd() * 100, 0, 100) + "%");
            lanes.querySelector(".sequence-playhead")?.setAttribute("aria-valuenow", String(sceneCursor));
            return;
        }
        const runtime = data ? ((data.finish - data.start) / data.rate).toFixed(2) + " s" : "—";
        get("sequenceDuration").textContent = "Clipe " + seconds.toFixed(2) + " s · Trecho em execução " + runtime
            + " · Cursor " + cursor.toFixed(2) + " s";
        if (data) lanes.style.setProperty("--sequence-cursor", clamp((cursor - data.start) / Math.max((isScene() ? sceneEnd() : data.finish) - data.start, 0.01) * 100, 0, 100) + "%");
    }

    function changed() {
        if (paused && isScene() && data.tracks.length) setSceneCursor(Math.min(sceneCursor, sceneEnd()), true);
        else if (paused) hooks.stop();
        if (isScene() && !data.clips.length && !data.tracks.length && !data.scenes?.length) return clear();
        showStatus("");
        hooks.changed();
        render();
    }

    function defaults() {
        return { version: 1, start: 0, finish: duration > 0 ? Math.max(0.01, Math.floor(duration * 1000) / 1000) : 1,
            rate: 1, tracks: [] };
    }

    function addClip(force = false, newLane = false) {
        const animation = hooks.animation();
        if (!animation.dict || !animation.anim) {
            if (force) showStatus("Selecione um dicionário e um clipe.", true);
            return Promise.resolve();
        }
        const session = generation;
        const start = insertAtCursor ? sceneCursor : null, targetRow = activeRow;
        clipQueue = clipQueue.then(async () => {
            if (session !== generation || (data && !isScene())) return;
            const repeated = data?.clips.some(clip => clip.dict === animation.dict && clip.anim === animation.anim);
            if (!force && repeated) return;
            const result = await hooks.getDuration(animation);
            if (session !== generation) return;
            if (!result?.ok) return showStatus(result?.error || "Não foi possível ler a duração do clipe.", true);
            const sourceDuration = result.duration;
            const rate = clamp(animation.playbackRate || 1, 0.1, 8.9);
            const appliedRate = safeRate(rate);
            const length = Math.max(0.02, Math.floor(sourceDuration / appliedRate * 1000) / 1000);
            const firstClip = !data;
            data ||= { version: 2, start: 0, finish: length, rate: 1, tracks: [], clips: [] };
            if (data.clips.length >= 24) return showStatus("O roteiro já tem 24 clipes.", true);
            const at = start ?? (data.clips.length ? clipEnd() : 0);
            if (at + length > maxTime) return showStatus("O roteiro permite até 24 horas.", true);
            const lane = newLane ? rowCount + 1 : targetRow;
            if (lane > 48) return showStatus("O roteiro permite até 48 trilhas.", true);
            if (overlapsLane(lane, at, at + length)) {
                return showStatus("Posicione o cursor em um espaço livre ou adicione o clipe em nova trilha.", true);
            }
            clipSelection = { dict: animation.dict, anim: animation.anim, flag: animation.flag,
                blendIn: animation.blendIn, blendOut: animation.blendOut, at, length, trim: 0, rate: appliedRate,
                sourceDuration, lane, cutPrevious: false };
            data.clips.push(clipSelection); activeRow = lane; selectedScene = null;
            if (firstClip) {
                for (const prop of (hooks.props?.() || []).slice(0, 16)) data.tracks.push(newTrack("prop", prop));
            }
            if (force) inspect("clip");
            sceneCursor = at;
            insertAtCursor = false;
            selected = null;
            selectedEvent = null;
            changed();
        }).catch(() => showStatus("Não foi possível adicionar o clipe.", true));
        return clipQueue;
    }

    function inspect(kind) {
        inspector.hidden = false;
        hooks.inspect(kind);
    }

    function addBlock(track) {
        if (!hasBlocks(track)) return showStatus("Selecione uma âncora que aceite blocos na linha do tempo.", true);
        const start = clamp(sceneCursor, 0, maxTime - 0.02);
        if (track.blocks.some(block => block.start <= start && blockEnd(block) > start)) return showStatus("Já existe um bloco neste ponto.", true);
        const next = Math.min(maxTime, ...track.blocks.filter(b => b.start > start).map(b => b.start));
        if (next - start < 0.02) return showStatus("Espaço insuficiente.", true);
        selectedEvent = { start, finish: Math.min(next, Math.max(sceneEnd(), start + 1)), followEnd: next === maxTime && start < sceneEnd() - 0.02 };
        if (track.kind === "prop") selectedEvent.ending = track.exclusive === false ? "detach" : "remove";
        track.blocks.push(selectedEvent);
        selected = track.id;
        clipSelection = null;
        changed();
        focusTrack(track, selectedEvent);
    }

    function assignEditorProp(track, prop) {
        const { editorId, ...attachment } = prop;
        Object.assign(track, attachment);
        if (editorId != null) editorLinks.set(track.id, editorId);
    }

    function sameAttachment(track, prop) {
        if (track.model !== prop.model || track.boneId !== prop.boneId || track.rotationOrder !== prop.rotationOrder) return false;
        return ["offset", "rotation"].every(key => ["x", "y", "z"].every(axis => track[key]?.[axis] === prop[key]?.[axis]));
    }

    function syncEditorProps() {
        if (!data || !editorLinks.size) return;
        const sources = new Map(hooks.props().map(prop => [prop.editorId, prop]));
        let updated = false;
        for (const track of data.tracks) {
            const id = editorLinks.get(track.id);
            if (id == null) continue;
            const prop = sources.get(id);
            if (!prop) {
                editorLinks.delete(track.id);
            } else if (!sameAttachment(track, prop)) {
                if (track.label === track.model) track.label = prop.model;
                assignEditorProp(track, prop);
                updated = true;
            }
        }
        if (updated) changed();
    }

    function newTrack(kind, prop) {
        let id;
        do { id = kind + "_" + (++nextId); } while (data.tracks.some(t => t.id === id));
        const common = { id, kind, label: kind === "prop" ? prop?.model || "Prop" : "Partícula", events: [],
            offset: zero(), rotation: zero(), boneId: 57005 };
        const fields = kind === "prop" ? { model: "", rotationOrder: 2 }
            : { asset: "", effect: "", scale: 1, anchor: "none", loop: true, seconds: 2, impactWaitMs: 5000 };
        const track = { ...common, ...fields };
        if (kind === "prop" && prop) assignEditorProp(track, prop);
        if (isScene()) track.blocks = kind === "prop"
            ? [{ start: 0, finish: sceneEnd(), followEnd: true, ending: "remove" }] : [];
        return track;
    }

    function addTrack(kind, prop) {
        if (!data) data = { version: 2, start: 0, finish: 2, rate: 1, tracks: [], clips: [] };
        if (data.tracks.length >= 16) return showStatus("O roteiro já tem 16 trilhas.", true);
        const track = newTrack(kind, prop || (kind === "prop" ? hooks.selectedProp() : undefined));
        if (isScene() && insertAtCursor && track.blocks.length) {
            const start = Math.min(maxTime - 0.02, sceneCursor);
            Object.assign(track.blocks[0], { start, finish: Math.min(maxTime, Math.max(sceneEnd(), start + 1)), followEnd: false });
        }
        if (!data.clips?.length && isScene() && !data.tracks.length) {
            track.row = activeRow;
            if (track.blocks[0] && !insertAtCursor) Object.assign(track.blocks[0], { finish: 2, followEnd: false });
        }
        data.tracks.push(track);
        selected = track.id;
        selectedEvent = null;
        clipSelection = null;
        inspect(track.kind);
        changed();
    }

    function eventTimeAtCursor() {
        return clamp(round(isScene() ? sceneCursor : cursor), data.start, isScene() ? maxTime : data.finish);
    }

    function setTimedTrigger(event, time = lastTimedPosition.get(event) ?? eventTimeAtCursor()) {
        event.trigger = "time";
        event.time = clamp(time, data.start, isScene() ? maxTime : data.finish);
        delete event.source;
        delete event.windowStart;
        delete event.windowFinish;
        delete event.repeatHits;
    }

    function drawActionLinks(track) {
        actionsPane.append(button("Editar " + trackName(track), () => focusTrack(track)));
        for (const e of track.events) actionsPane.append(button(actions[track.kind][e.action] + " · " +
            (e.trigger === "impact" ? "Impacto de " + (e.source || "?") : e.time + " s"), () => {
            selected = data.eventLanes?.find(l => l.id === e.lane) || track.id;
            selectedEvent = e;
            inspect("action");
            render();
        }));
    }

    function renderActionsPane() {
        actionsPane.replaceChildren();
        if (selectedEvent?.action || data?.eventLanes?.includes(selected)) return;
        const track = data?.tracks.find(item => item.id === selected);
        if (track && track.anchor !== "none") {
            if (isScene()) drawActionLinks(track);
            actionsPane.append(button("Novo evento no cursor", () => addEvent(track)));
            return;
        }
        const message = track ? "Configure a âncora da partícula para adicionar um evento."
            : clipSelection ? "Selecione uma trilha de prop ou partícula para adicionar um evento."
            : "Selecione uma trilha na linha do tempo para criar ou editar uma ação.";
        const notice = node("p", message, "editor-feedback is-error");
        notice.setAttribute("role", "alert");
        actionsPane.append(notice);
    }

    function eventTargets() {
        return data.tracks.filter(track => track.anchor !== "none");
    }

    function addEventLane() {
        data.eventLanes ??= [];
        if (data.eventLanes.length >= 16) return showStatus("Use até 16 trilhas de eventos.", true);
        let number = 1;
        while (data.eventLanes.some(lane => lane.id === "eventos_" + number || lane.label === "Eventos " + number)) number++;
        const lane = { id: "eventos_" + number, label: "Eventos " + number };
        data.eventLanes.push(lane);
        chooseEventLane(lane);
        changed();
    }

    function chooseEventLane(lane) {
        selected = lane;
        selectedEvent = null;
        clipSelection = null;
        inspect("action");
    }

    function addLaneEvent(lane) {
        if (eventTargets().length > 1) { chooseEventLane(lane); render(); return; }
        const track = eventTargets()[0];
        if (track) addEvent(track, lane);
        else showStatus("Adicione um prop ou configure uma partícula para criar eventos.", true);
    }

    function drawEventLane(lane) {
        inspector.append(node("h3", "Trilha de eventos"));
        field(inspector, "ID da trilha", lane.id, value => {
            const id = value.trim();
            if (!/^[A-Za-z0-9_.@_-]{1,64}$/.test(id) || data.eventLanes.some(item => item !== lane && item.id === id)) {
                render();
                return showStatus("Informe um ID válido e único.", true);
            }
            for (const track of data.tracks) for (const event of track.events) {
                if (event.lane === lane.id) event.lane = id;
            }
            lane.id = id;
            changed();
        });
        field(inspector, "Nome da trilha", lane.label, value => {
            lane.label = Array.from(value.trim()).slice(0, 20).join("") || lane.id;
            changed();
        });
        field(inspector, "Adicionar ação ao alvo", "", id => {
            const target = eventTargets().find(t => t.id === id);
            if (target) addEvent(target, lane);
        }, [["", "Selecione"], ...eventTargets().map(t => [t.id, trackName(t)])]);
    }

    function addEvent(track, lane) {
        if (data.tracks.reduce((sum, t) => sum + t.events.length + 2 * (t.blocks?.length || 0), 0) >= 96) {
            return showStatus("Limite de 96 eventos. Cada bloco ocupa dois eventos.", true);
        }
        selectedEvent = { action: track.kind === "prop" ? "attach" : "start",
            trigger: "time", time: eventTimeAtCursor() };
        if (track.kind === "fx" && track.anchor === "impact") {
            selectedEvent.trigger = "impact";
            selectedEvent.time = 0;
            const sources = impactSources();
            if (sources.length === 1) selectedEvent.source = sources[0].id;
        } else if (track.kind === "fx" && track.propTrigger) {
            selectedEvent.action = "stop";
        }
        if (isScene()) {
            if (!lane) selectedEvent.row = track.row;
            if (selectedEvent.trigger === "impact") impactWindow(selectedEvent);
        }
        track.events.push(selectedEvent);
        if (lane) selectedEvent.lane = lane.id;
        selected = lane || track.id;
        clipSelection = null;
        inspect("action");
        changed();
    }

    function impactSources() {
        return data.tracks.filter(t => t.kind === "prop");
    }

    function impactWindow(event) {
        const start = clamp(round(sceneCursor), 0, maxTime - 0.02);
        Object.assign(event, { windowStart: start, windowFinish: Math.min(maxTime, Math.max(sceneEnd(), start + 1)),
            surface: "ground", repeatHits: true });
    }

    function drawEvent(track, event) {
        const lane = data.eventLanes?.find(item => item.id === event.lane);
        inspector.append(button("Voltar à trilha", () => {
            if (!lane && isScene()) return focusTrack(track);
            selectedEvent = null;
            inspect(lane ? "action" : track.kind);
            render();
        }), node("h3", "Evento"));
        linkField(event);
        if (data.eventLanes?.length) {
            field(inspector, "Trilha do evento", event.lane || "", value => {
                delete event.row;
                if (value) event.lane = value;
                else delete event.lane;
                selected = data.eventLanes.find(item => item.id === value) || track.id;
                changed();
            }, [["", "Trilha do alvo"], ...data.eventLanes.map(item => [item.id, item.label])]);
        }
        field(inspector, "Alvo da ação", track.id, value => {
            const target = eventTargets().find(item => item.id === value);
            if (!target || target === track) return;
            track.events.splice(track.events.indexOf(event), 1);
            target.events.push(event);
            if (!lane && event.row === track.row) event.row = target.row;
            selected = lane || target.id;
            changed();
        }, eventTargets().filter(t => t.kind === track.kind && (event.action !== "start" ||
            (!t.propTrigger && (t.anchor !== "impact" || event.trigger === "impact")))).map(item => [item.id, item.label + " (" + item.id + ")"]));
        const add = (label, key, options) => field(inspector, label, event[key], value => { event[key] = value; changed(); }, options);
        const needsThrowTime = event.action === "throw" && event.trigger !== "time";
        field(inspector, "Ação", event.action, value => {
            event.action = value;
            if (value === "spawn") Object.assign(event, { location: event.trigger === "impact" ? "impact" : "ground", seconds: event.seconds ?? 0 });
            if (value === "throw") {
                if (event.trigger !== "time") setTimedTrigger(event);
                Object.assign(event, { speed: event.speed ?? 6, lift: event.lift ?? 1, timeout: event.timeout ?? 5,
                    surface: event.surface ?? "any", cut: event.cut ?? false });
            }
            changed();
        }, track.propTrigger ? [["stop", "Parar FX"]] : Object.entries(actions[track.kind]));

        const timed = ["time", isScene() ? "Tempo do roteiro" : "Tempo do clipe"];
        const impact = ["impact", "Impacto do prop"];
        if (needsThrowTime) {
            const warning = node("p", "Este arremesso antigo está sem um segundo válido. Posicione o cursor e use o botão abaixo.", "editor-feedback is-error");
            warning.setAttribute("role", "alert");
            inspector.append(warning, button("Usar o cursor como ponto de arremesso", () => {
                setTimedTrigger(event, eventTimeAtCursor());
                changed();
            }));
        } else {
            field(inspector, "Gatilho", event.trigger, value => {
                if (value === "time") setTimedTrigger(event);
                else {
                    if (event.trigger === "time") lastTimedPosition.set(event, event.time);
                    const sources = impactSources();
                    event.trigger = "impact";
                    event.time = 0;
                    delete event.finish;
                    event.source = track.kind === "prop" ? track.id : track.target || (sources.length === 1 ? sources[0].id : undefined);
                    if (isScene()) impactWindow(event);
                }
                if (event.action === "spawn") event.location = value === "impact" ? "impact" : "ground";
                changed();
            }, event.action === "throw" ? [timed] : track.anchor === "impact" && event.action === "start" ? [impact] : [timed, impact]);

            if (event.trigger === "impact") {
                const sources = impactSources();
                add("Prop que sofre o impacto", "source", [["", "Selecione"], ...sources.map(t => [t.id, trackName(t)])]);
                add("Atraso depois do impacto (s)", "time", [0, 30]);
                if (isScene()) {
                    if (event.windowStart == null) inspector.append(button("Definir intervalo de impacto", () => {
                        impactWindow(event); changed();
                    }));
                    else {
                        add("Ouvir a partir de (s)", "windowStart", [0, event.windowFinish - 0.019999]);
                        add("Ouvir até (s)", "windowFinish", [event.windowStart + 0.019999, maxTime]);
                        add("Superfície", "surface", [["ground","Chão"],["wall","Parede"],["any","Ambos"]]);
                        add("Repetir a cada impacto", "repeatHits", "check");
                    }
                    inspector.append(node("small", "Use Soltar ou Arremessar no prop de origem antes do impacto. O atraso deve caber no intervalo."));
                    if (track.anchor !== "impact" || event.action !== "start") inspector.append(button("Desvincular impacto e usar o cursor", () => {
                        setTimedTrigger(event, eventTimeAtCursor());
                        if (event.action === "spawn") event.location = "ground";
                        changed();
                    }));
                }
            } else if (isScene()) {
                const width = event.finish == null ? 0 : event.finish - event.time;
                field(inspector, "Início do evento (s)", event.time, value => {
                    event.time = value;
                    if (width > 0) event.finish = round(value + width);
                    changed();
                }, [0, round(maxTime - width)]);
                if (event.time <= maxTime - 0.019999) {
                    field(inspector, "Fim do evento (s)", eventEnd(event), value => {
                        event.finish = value;
                        changed();
                    }, [round(event.time + 0.02), maxTime]);
                }
                if (event.finish != null) inspector.append(button("Voltar ao disparo pontual", () => {
                    delete event.finish;
                    changed();
                }));
            } else add("Posição no clipe (s)", "time", [data.start, data.finish]);
        }
        if (event.action === "spawn") {
            add("Criar em", "location", [["ground", "Chão à frente do ped"], ["impact", "Local do impacto"]]);
            add("Remover após (s, 0 até o roteiro terminar)", "seconds", [0, 30]);
        } else if (event.action === "throw") {
            add("Velocidade horizontal (m/s, negativo para trás)", "speed", [-100, 100]);
            add("Velocidade vertical (m/s)", "lift", [-100, 100]);
            add("Limite de espera do impacto (s)", "timeout", [0.5, 30]);
            add("Superfície válida", "surface", [["any", "Parede ou chão"], ["ground", "Somente chão"], ["wall", "Somente parede"]]);
            add("Parar efeitos anteriores no impacto", "cut", "check");
            add("Encerrar roteiro no impacto", "endSceneOnImpact", "check");
        }
        inspector.append(button("Remover evento", () => {
            track.events.splice(track.events.indexOf(event), 1);
            selectedEvent = null;
            if (!lane) inspect(track.kind);
            changed();
        }));
    }

    function removeTrack(track) {
        if (data.tracks.some(other => other !== track && (other.target === track.id
            || other.events.some(event => event.source === track.id)))) {
            return showStatus("Troque a âncora ou o gatilho das trilhas que usam este prop antes de excluí-lo.", true);
        }
        data.tracks = data.tracks.filter(other => other !== track);
        editorLinks.delete(track.id);
        if (selected === track.id) { selected = null; selectedEvent = null; }
        changed();
        if (isScene()) setSceneCursor(Math.min(sceneCursor, sceneEnd()), true);
        else if (!data) hooks.openProp();
    }

    function trackTools(track, label, scene) {
        const tools = node("div", "", "sequence-track-head");
        tools.append(label);
        const controls = node("div", "", "sequence-lane-tools");
        if (scene && hasBlocks(track)) controls.append(button("+ Bloco", () => addBlock(track)));
        const remove = button("Excluir", () => removeTrack(track));
        remove.setAttribute("aria-label", "Excluir trilha");
        if (track.anchor !== "none") controls.append(button("+ Evento", () => addEvent(track)));
        controls.append(remove);
        tools.append(controls);
        return tools;
    }

    function focusTrack(track, block) {
        if (playing && !paused) return;
        selected = track.id;
        selectedEvent = block || null;
        clipSelection = selectedScene = null;
        activeRow = block?.row || track.row || 1;
        inspect(track.kind);
        render();
        if (isScene()) {
            const inside = b => b.start <= sceneCursor && sceneCursor < blockEnd(b);
            const span = block || track.blocks.find(inside) || track.blocks[0];
            setSceneCursor(span && !inside(span) ? span.start : sceneCursor, true);
        }
        if (track.anchor !== "none" && !track.nativeWeapon && (track.anchor !== "prop" || track.target)) positionTrack(track);
        inspector.closest(".panel")?.scrollTo(0, 0);
    }

    function addLinkedFx(track) {
        if (data.tracks.length >= 16) return showStatus("O roteiro já tem 16 trilhas.", true);
        const fx = newTrack("fx");
        const [label, asset, effect, loop] = particlePresets[8];
        const span = track.blocks.find(b => b.start <= sceneCursor && sceneCursor < blockEnd(b));
        const start = Math.min(maxTime - 0.02, sceneCursor);
        const finish = span ? blockEnd(span) : Math.min(maxTime, Math.max(sceneEnd(), start + 1));
        Object.assign(fx, { label, asset, effect, loop, anchor: "prop", target: track.id,
            blocks: [{ start, finish: Math.max(start + 0.02, finish), followEnd: false }] });
        data.tracks.push(fx);
        changed();
        focusTrack(fx, fx.blocks[0]);
    }

    function drawRelations(track) {
        inspector.append(node("h3", "Vínculos · " + track.id));
        if (track.anchor !== "none") inspector.append(button("+ Ação no cursor", () => addEvent(track)));
        if (track.kind === "prop") inspector.append(button("+ Partícula neste prop", () => addLinkedFx(track)));
        if (track.anchor === "prop") {
            const parent = data.tracks.find(t => t.id === track.target);
            if (parent) inspector.append(button("Prop · " + trackName(parent), () => focusTrack(parent)));
        }
        for (const owner of data.tracks) {
            if (owner.target === track.id && owner.anchor === "prop") {
                inspector.append(button("FX · " + trackName(owner), () => focusTrack(owner)),
                    button("Desvincular " + owner.id + " e usar o ped", () => {
                        owner.anchor = "ped";
                        delete owner.target;
                        delete owner.propTrigger;
                        changed();
                    }));
            }
            for (const e of owner.events) {
                if (owner !== track && e.source !== track.id) continue;
                const range = e.trigger === "impact" ? "Impacto de " + (e.source || "?") +
                    (e.windowStart != null ? " · " + e.windowStart + "–" + e.windowFinish + " s" : "") :
                    e.time + (e.finish != null ? "–" + e.finish : "") + " s";
                inspector.append(button(actions[owner.kind][e.action] + " · " + owner.id + " · " + range, () => {
                    selected = data.eventLanes?.find(l => l.id === e.lane) || owner.id;
                    selectedEvent = e;
                    inspect("action");
                    render();
                }));
            }
        }
        inspector.append(button("Excluir trilha e blocos", () => removeTrack(track)));
    }

    function positionTrack(track) {
        const target = track.anchor === "prop" ? data.tracks.find(item => item.id === track.target) : undefined;
        hooks.transform(track, target, () => {
            if (data?.tracks.includes(track)) {
                editorLinks.delete(track.id);
                changed();
            }
        });
    }

    function ensureTriggerBlock(track) {
        if (isScene() && usesTriggerWindow(track) && !track.blocks?.length) {
            track.blocks = [{ start: 0, finish: sceneEnd(), followEnd: true }];
        }
    }

    function drawTrack(track) {
        inspector.append(node("h3", track.kind === "prop" ? "Prop" : "Partícula"));
        const add = (label, key, options) => field(inspector, label, track[key], value => { track[key] = value; changed(); }, options);
        add("Nome da trilha", "label");
        if (track.kind === "prop") {
            const source = track.nativeWeapon ? "native" : track.exclusive === false ? "external" : "prop";
            field(inspector, "Objeto da trilha", source, value => {
                track.nativeWeapon = value === "native";
                track.exclusive = value === "prop";
                if (value !== "prop") for (const b of track.blocks || []) {
                    if (b.ending === "remove") b.ending = "detach";
                }
                changed();
                render();
            }, [["prop", "Usar prop da animação"], ["external", "Objeto enviado pelo script"], ["native", "Usar attachment da arma equipada"]]);
            if (source === "external") inspector.append(node("p", "Envie o objeto com o ID " + track.id + ". Use Anexar e Desanexar."));
            if (track.nativeWeapon) {
                const hint = document.createElement("p");
                hint.textContent = "O bloco mostra a arma equipada no início e oculta no fim. Os ajustes de osso e prop não são usados na reprodução.";
                inspector.append(hint);
            }

            inspector.append(button("Voltar aos objetos do editor", () => {
                selected = selectedEvent = null;
                render();
                hooks.openProp();
            }));
            inspector.append(button("Copiar prop selecionado no editor", () => {
                const prop = hooks.selectedProp();
                if (!prop) return showStatus("Selecione um prop no painel de attachments.", true);
                assignEditorProp(track, prop);
                changed();
                focusTrack(track, selectedEvent);
            }));
            field(inspector, "Modelo", track.model, value => {
                track.model = value.trim();
                editorLinks.delete(track.id);
                changed();
                if (track.model) focusTrack(track, selectedEvent);
            });
        } else {
            const preset = particlePresets.findIndex(([, asset, effect]) => track.asset === asset && track.effect === effect);
            field(inspector, "Partículas populares", String(preset), value => {
                const choice = particlePresets[Number(value)];
                if (!choice) return;
                const [label, asset, effect, loop] = choice;
                Object.assign(track, { asset, effect, loop });
                if (track.label === "Partícula" || particlePresets.some(item => item[0] === track.label)) track.label = label;
                changed();
            }, [["-1", "Personalizada"], ...particlePresets.map(([label], index) => [String(index), label])]);
            field(inspector, "Banco de partículas", track.asset, value => { track.asset = value.trim(); changed(); });
            field(inspector, "Nome do efeito", track.effect, value => { track.effect = value.trim(); changed(); });
            field(inspector, "Âncora", track.anchor, value => {
                track.anchor = value;
                if (value === "ped" && isScene() && !track.blocks?.length && !track.events.length) {
                    track.blocks = [{ start: 0, finish: sceneEnd(), followEnd: true }];
                }
                if (value !== "prop") { delete track.propTrigger; delete track.target; }
                ensureTriggerBlock(track);
                changed();
                if (value !== "none" && (value !== "prop" || track.target)) positionTrack(track);
            }, [["none", "Nenhuma"], ["ped", "Osso do ped"], ["prop", "Prop da trilha"], ["impact", "Ponto de impacto"]]);
            if (track.anchor === "prop") {
                field(inspector, "Trilha do prop", track.target, value => {
                    track.target = value;
                    if (value && !track.blocks?.length && isScene()) track.blocks = [{start:0,finish:sceneEnd(),followEnd:true}];
                    track.impactWaitMs ??= 5000;
                    ensureTriggerBlock(track);
                    changed();
                    if (value) positionTrack(track);
                }, [["", "Selecione"], ...data.tracks.filter(t => t.kind === "prop").map(t => [t.id, trackName(t)])]);
                if (track.target) {
                    const options = [["", "Pelo tempo da trilha"], ...particleTriggers];
                    field(inspector, "Quando disparar a partícula", track.propTrigger || "", value => {
                        track.propTrigger = value || undefined;
                        track.impactWaitMs ??= 5000;
                        ensureTriggerBlock(track);
                        changed();
                    }, options);
                    if (track.propTrigger && track.propTrigger !== "launch") {
                        inspector.append(node("small", "O bloco de FX deve cobrir a queda e os impactos. Estenda o fim além de Soltar ou Arremessar."));
                        field(inspector, "Atraso após cada impacto (ms)", track.impactDelayMs ?? 0, value => {
                            track.impactDelayMs = value;
                            changed();
                        }, [0, 30000, 1]);
                        if (!isScene()) field(inspector, "Limite de espera do impacto (ms)", track.impactWaitMs ?? 5000, value => {
                            track.impactWaitMs = value;
                            changed();
                        }, [1, 30000, 1]);
                    }
                }
            } else if (track.anchor === "impact") {
                inspector.append(node("small", "O efeito aparece no local da colisão. Adicione um evento de impacto e selecione a trilha do prop arremessado."));
            }
            add("Escala", "scale", [0.05, 10]);
            add("Efeito contínuo", "loop", "check");
            if (track.loop) add("Duração (s, 0 para usar evento de parada)", "seconds", [0, 30]);
        }
        if (track.anchor !== "none" && (track.anchor !== "prop" || track.target)) {
            inspector.append(button("Editar âncora e posição", () => focusTrack(track, selectedEvent)));
        }
    }

    function eventEnd(event) {
        const length = event.action === "throw" ? (event.timeout ?? 5) : 0.75;
        return round(event.finish ?? Math.min(sceneEnd(), event.time + length));
    }

    function marker(track, event, rail, lane) {
        const action = actions[track.kind][event.action];
        const title = (event.trigger === "impact" ? "Impacto " + (event.source || "?") + " → " : "") + action + " · " + track.label;
        const choose = () => {
            activeRow = event.row || lane?.row || track.row || 1;
            selected = lane || track.id;
            selectedEvent = event;
            clipSelection = null;
            inspect("action");
            if (event.trigger === "time") {
                if (isScene()) setSceneCursor(event.time, true);
                else if (duration > 0) hooks.seek(event.time / duration);
            }
            render();
        };
        if (event.action === "throw" && event.trigger !== "time") return button("Arremessar · definir segundo", choose);
        if (isScene() && event.windowStart != null) {
            return interval(rail, title, "event-block", event.windowStart, event.windowFinish, choose, (a,b,edge,dest) => {
                if (b - a < 0.019999) return false;
                Object.assign(event, { windowStart: a, windowFinish: b, row: dest });
            });
        }
        if (event.trigger === "impact") return button(title + " · +" + event.time + " s", choose);
        if (isScene() && event.time <= maxTime - 0.019999) {
            const end = Math.max(eventEnd(event), Math.min(maxTime, event.time + 0.02));
            const block = interval(rail, title, "event-block", event.time, end, choose, (a, b, edge, dest) => {
                if (b - a < 0.019999) return false;
                event.row = dest;
                event.time = a;
                if (edge !== "move" || event.finish != null) event.finish = b;
            });
            block.title = title + " · " + event.time.toFixed(2) + "–" + end.toFixed(2) + " s";
            return block;
        }
        const out = button(title, choose);
        out.className = "sequence-marker";
        out.title = title + " aos " + event.time + " s";
        const place = () => {
            out.style.left = clamp((event.time - data.start) / Math.max((isScene() ? viewEnd() : data.finish) - data.start, 0.01) * 100, 0, 100) + "%";
        };
        place();
        out.onpointerdown = press => {
            if (press.button !== 0) return;
            const box = rail.getBoundingClientRect();
            let moved = false;
            out.setPointerCapture(press.pointerId);
            out.onpointermove = move => {
                if (Math.abs(move.clientX - press.clientX) < 4 && !moved) return;
                moved = true;
                event.time = clamp(round(data.start + clamp((move.clientX - box.left) / box.width, 0, 1) * ((isScene() ? viewEnd() : data.finish) - data.start)),
                    data.start, isScene() ? viewEnd() : data.finish);
                place();
            };
            out.onpointerup = out.onpointercancel = () => {
                out.onpointermove = null;
                if (moved) { hooks.changed(); choose(); }
            };
        };
        return out;
    }

    function showBlockEdges(track, block, rail, selectBlock) {
        const labels = actions[track.kind];
        const edges = [
            [block.start, track.kind === "prop" ? labels.attach : usesTriggerWindow(track) ? "Ativar gatilho" : labels.start],
            [blockEnd(block), track.kind === "prop" ? labels[block.ending || "detach"] : usesTriggerWindow(track) ? "Desativar gatilho" : labels.stop],
        ];
        for (const [index, [time, label]] of edges.entries()) {
            const boundary = index === 0 ? "Início do bloco" : "Fim do bloco";
            const title = boundary + " · " + label + " aos " + time.toFixed(2) + " s";
            const edge = button(index === 0 ? "Início" : "Fim", selectBlock);
            edge.title = title;
            edge.setAttribute("aria-label", title);
            edge.classList.add("sequence-block-edge");
            if (index === 1) edge.classList.add("is-ending");
            edge.style.left = clamp(time / viewEnd() * 100, 0, 100) + "%";
            rail.append(edge);
        }
    }

    function drawBlock(track, block) {
        inspector.append(button("Voltar à trilha", () => { selectedEvent = null; inspect(track.kind); render(); }), node("h3", track.label));
        const add = (label, key, options) => field(inspector, label, block[key], value => {
            block[key] = value; changed();
        }, options);
        linkField(block);
        add("Início (s)", "start", [0, blockEnd(block) - 0.02]);
        field(inspector, "Fim (s)", blockEnd(block), value => {
            block.finish = value; block.followEnd = false; changed();
        }, [block.start + 0.02, maxTime]);
        field(inspector, "Acompanhar o fim do roteiro", block.followEnd, value => {
            block.finish = blockEnd(block);
            block.followEnd = value;
            if (value) delete block.clipId;
            changed();
        }, "check");
        if (track.kind === "prop") {
            field(inspector, "Ao fim do bloco", block.ending, value => {
                block.ending = value;
                if (value === "throw" && block.speed == null) {
                    Object.assign(block, { speed: 6, lift: 1, timeout: 5, surface: "any", cut: false });
                }
                changed();
            }, track.exclusive === false && !track.nativeWeapon ? [["detach", "Desanexar"]] : [["detach", "Soltar no mundo"], ["remove", "Apagar prop"], ["throw", "Arremessar"]]);
            if (block.ending === "throw") {
                add("Velocidade horizontal (m/s, negativo para trás)", "speed", [-100, 100]);
                add("Velocidade vertical (m/s)", "lift", [-100, 100]);
                add("Tempo limite de espera (s)", "timeout", [0.5, 30]);
                add("Superfície válida", "surface", [["any", "Parede ou chão"], ["ground", "Somente chão"], ["wall", "Somente parede"]]);
                add("Parar efeitos anteriores no impacto", "cut", "check");
                add("Encerrar roteiro no impacto", "endSceneOnImpact", "check");
            }
        }
        inspector.append(button("Remover bloco", () => {
            if (usesTriggerWindow(track) && track.blocks.length === 1) {
                return showStatus("Ajuste o intervalo ou exclua a trilha para remover o último bloco de gatilho.", true);
            }
            track.blocks = track.blocks.filter(item => item !== block);
            selectedEvent = null;
            changed();
            setSceneCursor(Math.min(sceneCursor, sceneEnd()), true);
        }));
    }

    function overlapsLane(lane, start, finish, current) {
        return data.clips.some(clip => clip !== current && (clip.lane || 1) === lane &&
            start < clip.at + clip.length - 0.000001 && finish > clip.at + 0.000001);
    }

    function clipItems() {
        return data.tracks.flatMap(owner => [...owner.blocks, ...owner.events].map(item => ({owner, item})));
    }

    function linkField(item) {
        if (!isScene() || !data.clips.length || (item.trigger === "impact" && item.windowStart == null)) return;
        field(inspector, "Acompanhar clipe", item.clipId || "", id => {
            if (id) {
                item.clipId = id;
                if (item.followEnd) { item.finish = sceneEnd(); item.followEnd = false; }
            } else delete item.clipId;
            changed();
        }, [["", "Tempo independente"], ...data.clips.map(c => [c.clipId, c.anim + " · " + round(c.at) + " s · trilha " + c.lane])]);
    }

    // Map linked edges through source time. Validate the whole move before committing it.
    function placeClips(moves) {
        const edits = new Map();
        for (const {item} of clipItems()) {
            const move = item.clipId && moves.find(m => m.clip.clipId === item.clipId);
            if (!move) continue;
            const {clip, at, rate, trim} = move;
            const map = t => round(at + ((t - clip.at) * clip.rate + clip.trim - trim) / rate);
            const keys = item.trigger === "impact" ? ["windowStart","windowFinish"] :
                item.trigger ? ["time","finish"] : ["start","finish"];
            const first = map(item[keys[0]]);
            const last = item[keys[1]] == null ? null : map(item[keys[1]]);
            if (first < 0 || first > maxTime || (last != null && (last - first < 0.019999 || last > maxTime))) return false;
            const patch = { [keys[0]]: first };
            if (last != null) patch[keys[1]] = last;
            edits.set(item, patch);
        }
        for (const t of data.tracks) {
            const spans = t.blocks.map(b => edits.get(b) || b).sort((a,b) => a.start - b.start);
            if (spans.some((b,i) => i && b.start < blockEnd(spans[i-1]) - 0.000001)) return false;
        }
        for (const [item, patch] of edits) Object.assign(item, patch);
        for (const {clip, ...patch} of moves) Object.assign(clip, patch);
        return true;
    }

    function drawClip(clip) {
        inspector.append(node("h3", clip.anim));
        const updatePlacement = (lane, at, length, trim = clip.trim, rate = clip.rate, ripple = []) => {
            if (length < 0.02 || trim < 0 || trim + length * rate > (clip.sourceDuration || 600) + 0.005) {
                render();
                return showStatus("Confira os limites do trecho original.", true);
            }
            if (at + length > maxTime || (!ripple.length && overlapsLane(lane, at, at + length, clip))) {
                render();
                return showStatus("Posicione o clipe em um espaço livre na mesma trilha, dentro das 24 horas.", true);
            }
            if (!placeClips([{clip, lane, at, length, trim, rate}, ...ripple])) {
                render();
                return showStatus("O ajuste deixaria um vínculo fora dos limites ou sobreposto.", true);
            }
            activeRow = lane;
            changed();
        };
        field(inspector, "Trilha", String(clip.lane || 1), value => {
            updatePlacement(Number(value), clip.at, clip.length);
        }, Array.from({ length: Math.min(48, rowCount + 1) }, (_, index) => [String(index + 1), "Trilha " + (index + 1)]));
        field(inspector, "Encerrar animações anteriores ao iniciar", clip.cutPrevious, value => {
            clip.cutPrevious = value;
            changed();
        }, "check");
        field(inspector, "Início no roteiro (s)", clip.at, value => updatePlacement(clip.lane || 1, value, clip.length), [0, maxTime - 0.02]);
        field(inspector, "Duração no roteiro (s)", clip.length, value => updatePlacement(clip.lane || 1, clip.at, value), [0.02, maxTime]);
        const end = round(clip.trim + clip.length * clip.rate);
        field(inspector, "Início no original (s)", clip.trim, value =>
            updatePlacement(clip.lane, clip.at, (end - value) / clip.rate, value), [0, end]);
        field(inspector, "Fim no original (s)", end, value =>
            updatePlacement(clip.lane, clip.at, (value - clip.trim) / clip.rate), [clip.trim, clip.sourceDuration || 600]);
        field(inspector, "Velocidade deste clipe (×)", clip.rate, value => {
            const rate = safeRate(value);
            const length = clip.length * clip.rate / rate;
            const next = data.clips.filter(c => c.lane === clip.lane && c.at > clip.at);
            const shift = Math.max(0, clip.at + length - Math.min(...next.map(c => c.at)));
            const ripple = shift && next.every(c => c.at + c.length + shift <= maxTime)
                ? next.map(c => ({clip:c, at:c.at + shift, trim:c.trim, rate:c.rate})) : [];
            updatePlacement(clip.lane, clip.at, length, clip.trim, rate, ripple);
        }, [0.1, 8.9]);
        inspector.append(node("small", "Acima de 2×, inteiros usam 0,01× a menos. Ao alongar, clipes seguintes na mesma trilha avançam se faltar espaço."));
        inspector.append(node("h3", "Vínculos e itens no trecho"));
        for (const {owner, item} of clipItems()) {
            const start = item.windowStart ?? item.start ?? item.time;
            const end = item.windowFinish ?? (item.action ? item.finish ?? start + 0.001 : blockEnd(item));
            const bound = item.clipId === clip.clipId;
            if (!bound && (start >= clip.at + clip.length || end <= clip.at)) continue;
            const title = item.action ? actions[owner.kind][item.action] + " · " + owner.id : trackName(owner);
            inspector.append(button((bound ? "Vinculado · " : "") + title + " · " + round(start) + " s", () => {
                if (!item.action) return focusTrack(owner,item);
                clipSelection = null;
                selected = data.eventLanes?.find(l => l.id === item.lane) || owner.id;
                selectedEvent = item;
                inspect("action");
                render();
            }));
        }
        inspector.append(button("Encostar no anterior", () => {
            const ends = data.clips.filter(c => c !== clip && c.lane === clip.lane && c.at < clip.at).map(c => c.at + c.length);
            updatePlacement(clip.lane, Math.max(0, ...ends), clip.length);
        }));
        inspector.append(button("Remover clipe", () => {
            for (const {item} of clipItems()) if (item.clipId === clip.clipId) delete item.clipId;
            data.clips = data.clips.filter(item => item !== clip);
            clipSelection = null;
            changed();
        }));
    }

    function interval(rail, title, type, start, end, choose, apply) {
        const block = node("div", "", "sequence-block " + type);
        const content = button(title, choose);
        const left = button("", choose), right = button("", choose);
        left.className = "sequence-handle";
        right.className = "sequence-handle";
        left.setAttribute("aria-label", "Ajustar início");
        right.setAttribute("aria-label", "Ajustar fim");
        block.append(left, content, right);
        const extent = viewEnd();
        function place(a, b) {
            block.style.left = a * 100 / extent + "%";
            block.style.width = (b - a) * 100 / extent + "%";
        }
        place(start, end);
        function bind(node, edge) {
            node.onpointerdown = event => {
                if (event.button !== 0) return;
                const scroller = lanes.parentElement, initialScroll = scroller.scrollLeft;
                const scale = extent / rail.getBoundingClientRect().width;
                let target = rail;
                let a = start, b = end, moved = false;
                node.setPointerCapture(event.pointerId);
                node.onpointermove = move => {
                    if (!moved && Math.hypot(move.clientX - event.clientX, move.clientY - event.clientY) < 3) return;
                    moved = true;
                    const box = scroller.getBoundingClientRect();
                    if (move.clientY > box.bottom - 14) scroller.scrollTop += 12;
                    if (move.clientY < box.top + 14) scroller.scrollTop -= 12;
                    if (move.clientX > box.right - 24) scroller.scrollLeft += 15;
                    if (move.clientX < box.left + 24) scroller.scrollLeft -= 15;
                    if (edge === "move") {
                        target = [...lanes.querySelectorAll(".sequence-rail")].find(el => {
                            const rect = el.getBoundingClientRect();
                            return move.clientY >= rect.top && move.clientY <= rect.bottom;
                        }) || rail;
                        block.style.transform = "translateY(" + (target.getBoundingClientRect().top - rail.getBoundingClientRect().top) + "px)";
                        block.style.zIndex = "10";
                    }
                    const delta = (move.clientX - event.clientX + scroller.scrollLeft - initialScroll) * scale;
                    if (edge === "start") a = clamp(start + delta, 0, end - 0.02);
                    else if (edge === "end") b = clamp(end + delta, start + 0.02, maxTime);
                    else { a = clamp(start + delta, 0, maxTime - (end - start)); b = a + end - start; }
                    place(a, b);
                };
                node.onpointerup = () => {
                    node.onpointermove = null;
                    if (moved && apply(round(a), round(b), edge, Number(target.dataset.row)) !== false) {
                        choose();
                        changed();
                    }
                    else if (moved) render();
                };
                node.onpointercancel = () => { node.onpointermove = null; render(); };
            };
        }
        bind(left, "start"); bind(content, "move"); bind(right, "end");
        rail.append(block);
        return block;
    }

    function setSceneCursor(time, scrub = false) {
        sceneCursor = time;
        const clip = data.clips.find(item => time >= item.at && time < item.at + item.length);
        hooks.seekClip?.(clip, clip ? clip.trim + (time - clip.at) * clip.rate : null, time, read(), scrub);
        updateClock(duration ? cursor / duration : 0, duration);
    }

    function splitAtCursor() {
        if (!isScene() || playing && !paused) return;
        const t = round(sceneCursor);
        const inside = (start, end) => t - start >= 0.019999 && end - t >= 0.019999;
        const track = data.tracks.find(item => item.blocks?.includes(selectedEvent));
        if (selectedEvent) {
            const count = data.tracks.reduce((n, x) => n + x.events.length + 2 * (x.blocks?.length || 0), 0);
            if (count + (track ? 2 : 1) > 96) return showStatus("Limite de eventos atingido.", true);
        }
        if (track && track.blocks.length >= 24) return showStatus("Limite de 24 blocos.", true);
        if (selectedScene && data.scenes.length >= 24) return showStatus("Limite de 24 cenários.", true);
        if (selectedEvent?.windowStart != null) {
            if (!inside(selectedEvent.windowStart, selectedEvent.windowFinish)) return showStatus("Posicione o cursor dentro do intervalo.", true);
            const right = { ...copy(selectedEvent), windowStart: t };
            selectedEvent.windowFinish = t;
            data.tracks.find(t => t.events.includes(selectedEvent)).events.push(right);
            selectedEvent = right;
        } else if (selectedEvent && selectedEvent.trigger === "time" && selectedEvent.finish != null) {
            const owner = data.tracks.find(t => t.events.includes(selectedEvent));
            if (!owner || !inside(selectedEvent.time, selectedEvent.finish)) return showStatus("Posicione o cursor dentro do evento.", true);
            const right = { ...copy(selectedEvent), time: t };
            selectedEvent.finish = t;
            owner.events.push(right);
            selectedEvent = right;
        } else if (track && inside(selectedEvent.start, blockEnd(selectedEvent))) {
            const right = { ...copy(selectedEvent), start: t };
            Object.assign(selectedEvent, { finish: t, followEnd: false, ...(track.kind === "prop" ? { ending: track.exclusive === false ? "detach" : "remove" } : {}) });
            track.blocks.push(right);
            selectedEvent = right;
        } else if (selectedScene && inside(selectedScene.start, selectedScene.finish)) {
            const right = { ...selectedScene, start: t };
            selectedScene.finish = t;
            data.scenes.push(right);
            selectedScene = right;
        } else {
            const clip = data.clips.find(c => (c.lane || 1) === activeRow && inside(c.at, c.at + c.length));
            if (!clip) return showStatus("Posicione o cursor dentro do clipe na trilha ativa ou selecione um bloco.", true);
            if (data.clips.length >= 24) return showStatus("Limite de 24 clipes.", true);
            const length = t - clip.at;
            clipSelection = { ...clip, clipId: freshClipId(), at: t, trim: clip.trim + length * clip.rate,
                length: clip.length - length, cutPrevious: false };
            for (const {item} of clipItems()) {
                if (item.clipId === clip.clipId && (item.windowStart ?? item.start ?? item.time) >= t)
                    item.clipId = clipSelection.clipId;
            }
            clip.length = length;
            data.clips.push(clipSelection);
            selected = selectedEvent = selectedScene = null;
            inspect("clip");
        }
        changed();
    }

    document.addEventListener("keydown", e => {
        if (!isScene() || app.classList.contains("is-hidden") || !panel.getClientRects().length || e.repeat || e.ctrlKey || e.altKey || e.metaKey ||
            e.target.closest("input, textarea, select, [contenteditable]")) return;
        if (e.key.toLowerCase() === "s") { e.preventDefault(); splitAtCursor(); }
    });

    function addScene() {
        data ||= { version: 2, start: 0, finish: 2, rate: 1, tracks: [], clips: [] };
        data.scenes ||= [];
        if (data.scenes.length >= 24 || sceneCursor > maxTime - 0.02) return showStatus("Sem espaço para outro cenário.", true);
        selectedScene = { ...hooks.scene(), start: sceneCursor, finish: Math.min(maxTime, sceneCursor + 2), row: activeRow };
        data.scenes.push(selectedScene);
        selected = selectedEvent = clipSelection = null;
        inspect("action");
        changed();
    }

    function renderExtras(rails) {
        field(settings, "Cursor (s)", round(sceneCursor), value => {
            insertAtCursor = true;
            viewFloor = value;
            setSceneCursor(round(value), true);
            render();
        }, [0, maxTime]);
        settings.append(button("+ Trilha", () => {
            if (rowCount >= 48) return showStatus("Limite de 48 trilhas.", true);
            activeRow = ++rowCount;
            render();
            lanes.lastElementChild.scrollIntoView({ block: "nearest" });
        }), button("Dividir no cursor (S)", splitAtCursor), button("+ Cenário atual", addScene));
        if (selected || clipSelection) selectedScene = null;
        for (const item of data.scenes || []) {
            interval(rails.get(item.row || 1), "Cenário · " + (item.weather || item.color), "scene", item.start, item.finish, () => {
                selectedScene = item;
                selected = selectedEvent = clipSelection = null;
                activeRow = item.row || 1;
                inspect("action");
                render();
            }, (start, finish, edge, row) => { Object.assign(item, { start, finish, row }); });
            if (item === selectedScene) {
                inspector.append(node("h3", "Cenário"));
                field(inspector, "Início (s)", item.start, v => { item.start = v; changed(); }, [0, item.finish - 0.02]);
                field(inspector, "Fim (s)", item.finish, v => { item.finish = v; changed(); }, [item.start + 0.02, maxTime]);
                inspector.append(button("Usar cenário atual", () => { Object.assign(item, hooks.scene()); changed(); }),
                    button("Excluir cenário", () => { data.scenes = data.scenes.filter(x => x !== item); selectedScene = null; changed(); }));
            }
        }
        // Empilha os blocos simultâneos sem mudar o tempo ou a vinculação do efeito.
        for (const rail of rails.values()) {
            const ends = [];
            const blocks = [...rail.querySelectorAll(".sequence-block")].sort((a,b) => parseFloat(a.style.left) - parseFloat(b.style.left));
            for (const block of blocks) {
                const left = parseFloat(block.style.left);
                let level = ends.findIndex(end => end <= left + 0.00001);
                if (level < 0) level = ends.length;
                ends[level] = left + parseFloat(block.style.width);
                block.style.top = (5 + 32 * level) + "px";
            }
            rail.style.minHeight = Math.max(38, 32 * ends.length + 8) + "px";
        }
    }

    function freshClipId() {
        let id;
        do { id = "clip_" + (++nextId); } while (data.clips.some(c => c.clipId === id));
        return id;
    }

    function renderScene() {
        for (const c of data.clips) c.clipId ||= freshClipId();
        settings.append(button("Adicionar clipe", () => addClip(true)),
            button("Adicionar clipe em nova trilha", () => addClip(true, true)));
        if (insertAtCursor) settings.append(button("Adicionar clipe após o último", () => { insertAtCursor = false; addClip(true); }));
        const ruler = node("div", "", "sequence-ruler scene-ruler");
        const handle = button("", () => {});
        handle.className = "sequence-playhead";
        handle.setAttribute("role", "slider");
        handle.setAttribute("aria-label", "Posição do cursor do roteiro");
        handle.setAttribute("aria-valuemin", "0");
        const extent = viewEnd();
        handle.setAttribute("aria-valuemax", String(extent));
        let editFromCursor;
        const scrub = event => {
            const box = ruler.getBoundingClientRect();
            setSceneCursor(round(clamp((event.clientX - box.left) / box.width, 0, 1) * extent), editFromCursor);
            insertAtCursor = true;
        };
        ruler.onpointerdown = event => {
            if (event.button !== 0 || (playing && !paused)) return;
            editFromCursor = true;
            ruler.setPointerCapture(event.pointerId);
            ruler.onpointermove = scrub;
            scrub(event);
        };
        ruler.onpointerup = event => {
            if (!ruler.onpointermove) return;
            ruler.onpointermove = null;
            scrub(event);
            render();
        };
        ruler.onpointercancel = () => { ruler.onpointermove = null; };
        handle.onkeydown = event => {
            const step = event.shiftKey ? 0.5 : 0.05;
            if ((playing && !paused) || !["ArrowLeft", "ArrowRight"].includes(event.key)) return;
            event.preventDefault();
            setSceneCursor(round(clamp(sceneCursor + (event.key === "ArrowLeft" ? -step : step), 0, viewEnd())), true);
            insertAtCursor = true;
        };
        ruler.append(handle);
        settings.append(button("Adicionar trilha de eventos", addEventLane));
        const divisions = Math.ceil(4 * Math.max(1, Number(get("timelineZoom").value)));
        for (let i = 0; i <= divisions; i++) ruler.append(node("span", (extent * i / divisions).toFixed(2) + " s"));
        lanes.append(ruler);
        const rails = new Map();
        rowCount = Math.max(rowCount, ...data.clips.map(c => c.lane || 1), ...(data.scenes || []).map(c => c.row || 1));
        for (const t of [...data.tracks, ...(data.eventLanes || [])]) {
            t.row ||= Math.min(48, rowCount + 1);
            rowCount = Math.max(rowCount, t.row, ...[...(t.blocks || []), ...(t.events || [])].map(b => b.row || 1));
        }
        const animationLanes = Array.from({ length: rowCount }, (_, i) => i + 1);
        for (const lane of animationLanes) {
            const activeLane = activeRow === lane;
            const row = node("div", "", "sequence-track cinematic" + (activeLane ? " is-selected" : ""));
            const rail = node("div", "", "sequence-rail");
            rail.dataset.row = lane;
            rails.set(lane, rail);
            const head = node("div", "", "sequence-track-head");
            head.append(button("Trilha " + lane, () => { activeRow = lane; render(); }));
            rail.onclick = e => {
                if (e.target !== rail || (playing && !paused)) return;
                activeRow = lane;
                insertAtCursor = true;
                setSceneCursor(round((e.clientX - rail.getBoundingClientRect().left) * viewEnd() / rail.getBoundingClientRect().width), true);
                render();
            };
            row.append(head, rail);
            lanes.append(row);
            for (const clip of data.clips.filter(item => (item.lane || 1) === lane)) {
                const block = interval(rail, clip.anim, "animation", clip.at, clip.at + clip.length,
                    () => {
                        clipSelection = clip; activeRow = clip.lane || 1; selectedScene = null;
                        selected = null;
                        selectedEvent = null;
                        if (!insertAtCursor || sceneCursor < clip.at || sceneCursor >= clip.at + clip.length) setSceneCursor(clip.at);
                        inspect("clip");
                        render();
                    },
                    (a, b, edge, dest) => {
                        const trim = edge === "start" ? round(clip.trim + (a - clip.at) * clip.rate) : clip.trim;
                        if (trim < 0 || (clip.sourceDuration && trim + (b - a) * clip.rate > clip.sourceDuration + 0.005)) {
                            showStatus("O recorte ultrapassa o clipe original.", true);
                            return false;
                        }
                        if (overlapsLane(dest, a, b, clip)) {
                            showStatus("Posicione o clipe em um espaço livre na mesma trilha.", true);
                            return false;
                        }
                        if (!placeClips([{clip, lane:dest, trim, at:a, length:round(b-a), rate:clip.rate}])) {
                            showStatus("Confira os limites dos blocos vinculados.", true);
                            return false;
                        }
                    });
                block.classList.toggle("is-current", clipSelection === clip);
                if (clip.cutPrevious) block.title = "Encerra as animações anteriores ao iniciar.";
            }
        }
        for (const track of data.tracks) {
            track.blocks ||= [];
            const rail = rails.get(track.row), row = rail.parentElement;
            const chooseTrack = () => focusTrack(track);
            const name = button(track.label, chooseTrack);

            name.setAttribute("aria-pressed", String(track.id === selected));
            row.firstElementChild.append(trackTools(track, name, true));
            for (const block of hasBlocks(track) ? track.blocks : []) {
                const selectBlock = () => focusTrack(track, block);
                const condition = track.anchor === "impact" ? "No impacto" : particleTriggers.find(([id]) => id === track.propTrigger)?.[1];
                const channel = rails.get(block.row || track.row);
                interval(channel, condition ? track.label + " · " + condition : track.label, track.kind,
                    block.start, blockEnd(block), selectBlock, (a, b, edge, dest) => {
                        if (track.blocks.some(item => item !== block && a < blockEnd(item) && b > item.start)) {
                            showStatus("Posicione o bloco em um espaço livre da trilha.", true);
                            return false;
                        }
                        block.row = dest; block.start = a; block.finish = b; block.followEnd = false;
                    });
                showBlockEdges(track, block, channel, selectBlock);
            }
            const impacts = node("div", "", "sequence-impact");
            if (track.anchor === "none") rail.append(node("span", "Escolha uma âncora", "particle-trigger-label"));
            for (const event of track.events) {
                if (event.lane || track.anchor === "none" || (track.propTrigger && event.action !== "stop")
                    || (track.anchor === "impact" && event.trigger !== "impact" && event.action === "start")) continue;
                const channel = rails.get(event.row) || rail;
                (event.trigger === "time" || event.windowStart != null ? channel : impacts).append(marker(track, event, channel));
            }
            if (impacts.children.length) { impacts.prepend(node("small", "No impacto")); row.append(impacts); }
            if (!clipSelection && selected === track.id) {
                if (selectedEvent?.action) drawEvent(track, selectedEvent);
                else {
                    drawTrack(track);
                    if (track.blocks.includes(selectedEvent)) drawBlock(track, selectedEvent);
                    drawRelations(track);
                }
            }
        }
        for (const lane of data.eventLanes || []) {
            const rail = rails.get(lane.row), row = rail.parentElement;
            const name = button(lane.label, () => { chooseEventLane(lane); render(); });
            name.title = lane.id;
            name.setAttribute("aria-pressed", String(selected === lane));
            const tools = node("div", "", "sequence-track-head");
            const controls = node("div", "", "sequence-lane-tools");
            controls.append(button("+ Evento", () => addLaneEvent(lane)), button("Excluir", () => {
                for (const track of data.tracks) for (const event of track.events) {
                    if (event.lane === lane.id) delete event.lane;
                }
                data.eventLanes = data.eventLanes.filter(item => item !== lane);
                if (selected === lane) { selected = null; selectedEvent = null; }
                changed();
            }));
            tools.append(name, controls);
            row.firstElementChild.append(tools);
            const impacts = node("div", "", "sequence-impact");
            const entries = data.tracks.flatMap(track => track.events.filter(event => event.lane === lane.id)
                .map(event => ({ track, event })));
            entries.sort((a, b) => a.event.time - b.event.time);
            for (const { track, event } of entries) {
                const channel = rails.get(event.row) || rail;
                const mark = marker(track, event, channel, lane);
                (event.trigger === "time" || event.windowStart != null ? channel : impacts).append(mark);
                if (selected === lane && selectedEvent === event) drawEvent(track, event);
            }
            if (impacts.children.length) { impacts.prepend(node("small", "No impacto")); row.append(impacts); }
            if (selected === lane && !selectedEvent) drawEventLane(lane);
        }
        renderExtras(rails);
        updateTransportControls();
        if (clipSelection) drawClip(clipSelection);
    }

    function convertLegacy() {
        const animation = hooks.animation();
        if (!animation.dict || !animation.anim) return showStatus("Selecione o clipe do roteiro antigo.", true);
        const start = data.start, rate = data.rate;
        const length = (data.finish - start) / rate;
        data.clips = [{ dict: animation.dict, anim: animation.anim, flag: animation.flag,
            blendIn: animation.blendIn, blendOut: animation.blendOut, at: 0, length, trim: start, rate, lane: 1 }];
        for (const track of data.tracks) {
            for (const event of track.events) {
                if (event.trigger === "time") {
                    event.time = clamp((event.time - start) / rate, 0, length);
                    if (event.finish != null) {
                        const end = clamp((event.finish - start) / rate, 0, length);
                        if (end - event.time >= 0.019999) event.finish = end;
                        else delete event.finish;
                    }
                }
            }
        }
        data.version = 2;
        data.start = 0;
        data.finish = length;
        data.rate = 1;
        data.tracks.forEach(ensureTriggerBlock);
        changed();
        hooks.notify?.("Roteiro convertido para trilhas de clipes.");
    }

    function render() {
        const sidebar = inspector.closest(".panel");
        const scrollTop = sidebar?.scrollTop;
        const scroller = lanes.parentElement;
        const { scrollTop: trackTop, scrollLeft: trackLeft } = scroller;
        settings.replaceChildren(); lanes.replaceChildren(); inspector.replaceChildren();
        const focused = data?.tracks.find(t => t.id === selected);
        app.classList.toggle("editing-track", focused?.kind === "prop" && !selectedEvent?.action);
        hooks.selection?.(focused);
        renderActionsPane();
        get("sequencePreview").hidden = !data;
        get("previewClip").hidden = !data;
        get("sceneRateField").hidden = !data;
        get("clipRateField").hidden = !!data;
        get("clipPlaybackPresets").hidden = !!data;
        get("clipTransport").hidden = !!data;
        if (!data) {
            settings.append(button("Adicionar primeiro clipe", () => addClip(true)), button("+ Cenário atual", addScene));
        } else if (isScene()) {
            renderScene();
        } else {
            settings.append(button("Usar trilha de clipes", convertLegacy));
            field(settings, "Início no clipe (s)", data.start, value => { data.start = value; changed(); }, [0, 600]);
            field(settings, "Fim no clipe (s)", data.finish, value => { data.finish = value; changed(); }, [0.01, 600]);
            field(settings, "Velocidade aplicada (×)", data.rate, value => {
                data.rate = safeRate(value);
                changed();
            }, [0.1, 8.9]);
            settings.append(button("Usar clipe inteiro", () => {
                if (!duration) return showStatus("Reproduza ou carregue o clipe primeiro.", true);
                data.start = 0; data.finish = defaults().finish;
                changed();
            }));
            const presets = node("div", "", "sequence-toolbar");
            for (const rate of [1, 1.5, 2.1, 2.5, 3.1, 3.5, 4.1, 4.5]) {
                const preset = button(rate === 1 ? "Natural" : rate + "×", () => { data.rate = rate; changed(); });
                preset.setAttribute("aria-pressed", String(data.rate === rate));
                presets.append(preset);
            }
            settings.append(presets);
            const scale = node("div", "", "sequence-ruler");
            for (let i = 0; i <= 4; i++) scale.append(node("span", (data.start + (data.finish - data.start) * i / 4).toFixed(2) + " s"));
            lanes.append(scale);
            for (const track of data.tracks) {
                const row = node("div", "", "sequence-track" + (selected === track.id ? " is-selected" : ""));
                const name = button(track.label, () => {
                    selected = track.id;
                    selectedEvent = null;
                    inspect(track.kind);
                    render();
                });
                name.setAttribute("aria-pressed", String(track.id === selected));
                const rail = node("div", "", "sequence-rail");
                const impacts = node("div", "", "sequence-impact");
                for (const event of track.events) {
                    (event.trigger === "time" ? rail : impacts).append(marker(track, event, rail));
                }
                row.append(trackTools(track, name, false), rail);
                if (impacts.children.length) { impacts.prepend(node("small", "No impacto")); row.append(impacts); }
                lanes.append(row);
                if (track.id === selected) {
                    if (selectedEvent) drawEvent(track, selectedEvent);
                    else drawTrack(track);
                }
            }
        }
        inspector.hidden = !inspector.childElementCount;
        updateClock(duration ? cursor / duration : 0, duration);
        if (sidebar) sidebar.scrollTop = scrollTop;
        scroller.scrollTop = trackTop;
        scroller.scrollLeft = trackLeft;
    }

    function setCompact(compact) {
        panel.classList.toggle("is-compact", compact);
        get("openSequence").hidden = !compact;
        get("closeSequence").hidden = compact;
    }

    const resize = get("sequenceResize");
    function resizeDock(height) {
        const max = Math.floor(window.innerHeight * 0.65);
        const size = Math.round(clamp(height, 140, Math.max(140, max)));
        panel.style.setProperty("--dock-height", size + "px");
        resize.setAttribute("aria-valuenow", size);
        resize.setAttribute("aria-valuemax", Math.max(140, max));
    }

    resize.setAttribute("aria-valuemin", "140");
    resize.addEventListener("pointerdown", event => {
        if (event.button !== 0) return;
        event.preventDefault();
        resize.focus();
        resize.setPointerCapture(event.pointerId);
        const startingHeight = panel.offsetHeight;
        resize.onpointermove = move => {
            const diff = event.clientY - move.clientY;
            if (Math.abs(diff) < 3 && panel.classList.contains("is-compact")) return;
            setCompact(false);
            resizeDock(startingHeight + diff);
        };
        resize.onlostpointercapture = () => { resize.onpointermove = null; };
    });
    resize.addEventListener("keydown", event => {
        if (!["ArrowUp", "ArrowDown"].includes(event.key)) return;
        event.preventDefault();
        const size = panel.offsetHeight;
        setCompact(false);
        resizeDock(size + (event.key === "ArrowUp" ? 24 : -24));
    });
    new ResizeObserver(() => {
        const height = panel.offsetHeight;
        if (height) {
            app.style.setProperty("--dock-used", height + "px");
            resize.setAttribute("aria-valuenow", height);
        }
    }).observe(panel);

    get("openSequence").onclick = () => setCompact(false);
    get("closeSequence").onclick = () => setCompact(true);
    get("sequenceAddProp").onclick = () => {
        if (playing && !paused) return;
        const before = data?.tracks.length || 0;
        addTrack("prop");
        if (data.tracks.length === before) return;
        if (isScene()) focusTrack(data.tracks.at(-1));
        else hooks.openProp();
    };
    get("sequenceAddFx").onclick = () => { if (!playing || paused) addTrack("fx"); };
    get("sequencePreview").onclick = () => hooks.preview(true);
    lanes.parentElement.addEventListener("wheel", event => {
        if (!isScene() || !event.ctrlKey) return;
        event.preventDefault();
        const zoom = get("timelineZoom");
        zoom.value = Number(zoom.value) - Math.sign(event.deltaY) * 0.25;
        zoom.dispatchEvent(new Event("input"));
    }, { passive: false });
    get("timelineZoom").oninput = event => {
        const scroller = lanes.parentElement;
        const position = scroller.scrollWidth ? scroller.scrollLeft / scroller.scrollWidth : 0;
        const zoom = Number(event.target.value);
        lanes.style.minWidth = Math.max(1, zoom) * 100 + "%";
        get("zoomValue").textContent = Math.round(zoom * 100) + "%";
        render();
        scroller.scrollLeft = position * scroller.scrollWidth;
    };

    function read() {
        return data ? copy(isScene() ? { ...data, rowCount, finish: sceneEnd() } : data) : undefined;
    }

    function clear() {
        generation++;
        clipQueue = Promise.resolve();
        lanes.style.minWidth = "100%";
        get("timelineZoom").value = 1;
        get("zoomValue").textContent = "100%";
        viewFloor = duration = cursor = 0; rowCount = activeRow = 1; selectedScene = null;
        editorLinks.clear();
        data = undefined;
        clipSelection = null; sceneCursor = 0; insertAtCursor = false;
        selected = null; selectedEvent = null;
        changed();
    }
    function updateTransportControls() {
        for (const row of lanes.querySelectorAll(".sequence-track")) row.inert = playing && !paused;
        const ruler = lanes.querySelector(".sequence-ruler");
        if (ruler) ruler.inert = playing && !paused;
    }

    return {
        clear,
        setPausedCursor(time) {
            if (isScene() && Number.isFinite(time)) this.updateProgress(time);
        },
        editPausedFrame() {
            if (paused && isScene()) setSceneCursor(sceneCursor, true);
        },
        selectEditorProp(id) {
            const track = data?.tracks.find(t => editorLinks.get(t.id) === id);
            if (!track || !isScene()) return false;
            focusTrack(track);
            return true;
        },
        hasSequence: () => !!data,
        openActions: renderActionsPane,
        hasTrack: track => data?.tracks.includes(track) === true,
        setPlaying(active, isPaused = false) {
            playing = active;
            paused = isPaused;
            updateTransportControls();
            for (const region of [settings, inspector]) region.inert = active && !isPaused;
            get("sequenceAddProp").disabled = active && !isPaused;
            get("sequenceAddFx").disabled = active && !isPaused;
        },
        updateProgress(seconds) {
            if (!data || !Number.isFinite(seconds)) return;
            if (isScene()) {
                sceneCursor = clamp(seconds, 0, sceneEnd());
                insertAtCursor = false;
                const timeField = settings.querySelector("input[type=number]");
                if (timeField && document.activeElement !== timeField) timeField.value = round(sceneCursor);
            }
            else if (duration > 0) cursor = clamp(data.start + seconds, data.start, data.finish);
            updateClock(duration ? cursor / duration : 0, duration);
        },
        addCurrentClip: () => addClip(),
        addNewProp(prop) {
            if (!isScene() || !prop) return;
            const placeholder = data.tracks.find(track => track.kind === "prop" && track.id === selected && !track.model);
            if (!placeholder) return addTrack("prop", prop);
            assignEditorProp(placeholder, prop);
            if (placeholder.label === "Prop") placeholder.label = prop.model;
            changed();
        },
        read,
        previewBindings: () => Object.fromEntries(editorLinks),
        syncEditorProps,
        restore(value) {
            generation++;
            viewFloor = 0; rowCount = activeRow = 1; selectedScene = null;
            editorLinks.clear();
            data = [1, 2].includes(Number(value?.version)) ? copy(value) : undefined;
            if (data) {
                data.version = Number(data.version);
                data.tracks = list(data.tracks);
                for (const track of data.tracks) {
                    track.events = list(track.events);
                    if (data.version === 2) track.blocks = list(track.blocks);
                }
                if (data.version === 2) {
                    data.clips = list(data.clips);
                    for (const clip of data.clips) clip.lane ||= 1;
                    data.eventLanes = list(data.eventLanes);
                    data.scenes = list(data.scenes);
                    rowCount = Math.max(1, Math.min(48, Number(data.rowCount) || 1));
                    if (!data.clips.length && !data.tracks.length && !data.scenes.length) data = undefined;
                    else data.tracks.forEach(ensureTriggerBlock);
                }
            }
            if (data) {
                const props = hooks.props();
                const used = new Set();
                for (const track of data.tracks.filter(item => item.kind === "prop")) {
                    const candidates = props.filter(prop => !used.has(prop.editorId) && sameAttachment(track, prop));
                    if (candidates.length === 1) {
                        const id = candidates[0].editorId;
                        editorLinks.set(track.id, id);
                        used.add(id);
                    }
                }
            }
            clipSelection = null; sceneCursor = 0; insertAtCursor = false;
            selected = null; selectedEvent = null;
            render();
        },
        hide() { inspector.hidden = true; showStatus(""); },
        updateClock,
        showStatus,
    };
}
