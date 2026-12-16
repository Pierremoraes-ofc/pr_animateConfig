function quoted(value) {
    return '"' + String(value ?? "").replace(/\\/g, "\\\\").replace(/"/g, '\\"')
        .replace(/[\x00-\x1f\x7f]/g, (character) => "\\" + String(character.charCodeAt(0)).padStart(3, "0")) + '"';
}

function vectorValues(vector) {
    return [vector.x, vector.y, vector.z].map((value) => Number(value).toFixed(5)).join(", ");
}

function vec3(vector) {
    return "vec3(" + vectorValues(vector) + ")";
}

export function forScully(draft, fallbackProps) {
    const { sequence } = draft;
    if (!sequence) return { animation: draft.animation, props: fallbackProps };
    const unsupported = reason => ({ error: "O Scully Emote Menu não suporta " + reason + ". Exporte o roteiro em JSON ou Lua." });
    if (sequence.scenes?.length) return unsupported("cenários da linha do tempo");
    if (sequence.tracks.some(track => track.kind === "fx")) return unsupported("trilhas de partículas do roteiro");
    if (sequence.tracks.some(track => track.events.length)) return unsupported("eventos da linha do tempo, como soltar ou arremessar");
    if (sequence.version === 1) {
        if (sequence.tracks.length || sequence.start !== 0 || sequence.rate !== 1) return unsupported("essa configuração de roteiro");
        return { animation: { ...draft.animation, duration: Math.round(sequence.finish * 1000) }, props: [] };
    }
    if (sequence.clips.length !== 1) return unsupported("sequências com mais de um clipe");
    const [clip] = sequence.clips;
    if (clip.at !== 0 || clip.trim !== 0 || clip.rate !== 1 || Math.abs(sequence.finish - clip.length) > 0.002) {
        return unsupported("clipes com atraso, recorte inicial ou velocidade alterada");
    }
    const props = [];
    for (const track of sequence.tracks) {
        const blocks = track.blocks || [];
        if (!blocks.length) continue;
        const [block] = blocks;
        const end = block.followEnd ? sequence.finish : block.finish;
        if (blocks.length !== 1 || block.start !== 0 || Math.abs(end - clip.length) > 0.002 || block.ending === "throw") {
            return unsupported("props que mudam de estado durante o clipe");
        }
        if (!track.model) return { error: "Preencha o modelo do prop antes de exportar para o Scully." };
        props.push(track);
    }
    return { animation: { ...clip, playbackRate: 1, duration: Math.round(clip.length * 1000) }, props };
}

export function formatExport(format, { id, label, animation }, props, rotations) {
    if (format === "values") {
        return props.map((prop) => [
            prop.model + " | bone " + prop.boneId + " | order " + prop.rotationOrder,
            vectorValues(prop.offset),
            vectorValues(prop.rotation),
        ].join("\n")).join("\n\n");
    }

    if (format === "native") {
        return props.map((prop, index) => [
            "-- " + prop.model.replace(/[\r\n]/g, " "),
            "AttachEntityToEntity(object" + (index + 1) + ", ped, GetPedBoneIndex(ped, " + prop.boneId + "),",
            "    " + vectorValues(prop.offset) + ", " + vectorValues(prop.rotation) + ",",
            "    true, true, false, true, " + prop.rotationOrder + ", true)",
        ].join("\n")).join("\n\n");
    }

    if (format === "scully") {
        const lines = [
            "{",
            "    Label = " + quoted(label || id) + ",",
            "    Command = " + quoted(id) + ",",
            "    Dictionary = " + quoted(animation.dict) + ",",
            "    Animation = " + quoted(animation.anim) + ",",
            "    Options = {",
        ];
        const flags = [];
        if (animation.flag === 50) flags.push("Stuck = true");
        else if ((animation.flag & 48) === 48) flags.push("Move = true");
        if ((animation.flag & 1) !== 0) flags.push("Loop = true");
        if (animation.duration > 0) lines.push("        Duration = " + Math.trunc(animation.duration) + ",");
        if (flags.length) lines.push("        Flags = { " + flags.join(", ") + " },");
        if (props.length) {
            lines.push("        Props = {");
            props.forEach((prop, index) => lines.push(
                "            {",
                "                Name = " + quoted(prop.model) + ",",
                "                Bone = " + prop.boneId + ",",
                "                Placement = { " + vec3(prop.offset) + ", " + vec3(rotations[index]) + " },",
                "            },",
            ));
            lines.push("        },");
        }
        return [...lines, "    },", "},"].join("\n");
    }

}
