AnimateSequenceSchema = {}
local schema = AnimateSequenceSchema

local actions = {
    prop = { spawn = true, attach = true, detach = true, throw = true, remove = true },
    fx = { start = true, stop = true },
}

local function bounded(value, min, max)
    local n = type(value) == 'number' and value or tonumber(value)
    if n and n == n and n >= min and n <= max then return n end
end

local function identifier(value)
    if type(value) == 'string' and #value <= 80 and value:match('^[%w_.@_-]+$') then return value end
end

local function vector(value, limit)
    if type(value) ~= 'table' then return end
    local x, y, z = bounded(value.x, -limit, limit), bounded(value.y, -limit, limit), bounded(value.z, -limit, limit)
    if x and y and z then return { x = x, y = y, z = z } end
end

function schema.safeSpeed(rate)
    if rate > 2 and math.abs(rate - math.floor(rate + 0.5)) < 0.00001 then
        return math.floor(rate + 0.5) - 0.01
    end
    return rate
end

function schema.rate(value)
    local rate = bounded(value, 0.1, 8.9)
    if not rate then return end
    return schema.safeSpeed(rate)
end

function schema.usesAnimationLayers(sequence)
    if type(sequence) ~= 'table' or type(sequence.clips) ~= 'table' then return false end
    for _, clip in ipairs(sequence.clips) do
        if type(clip) == 'table' and ((tonumber(clip.lane) or 1) > 1 or clip.cutPrevious == true) then return true end
    end
    return false
end

-- A ped has a primary and a secondary scripted animation slot.
function schema.clipPlan(clips)
    local plan, active = {}, {}
    local laneEnds = {}
    for _, clip in ipairs(clips) do
        local lane = clip.lane or 1
        if (laneEnds[lane] or 0) > clip.at + 0.000001 then
            return nil, 'Separe os clipes sobrepostos na mesma trilha de animação.'
        end
        laneEnds[lane] = clip.at + clip.length
        for slot, item in pairs(active) do
            if item.finish <= clip.at + 0.000001 then
                active[slot] = nil
            elseif clip.cutPrevious then
                item.finish = clip.at
                active[slot] = nil
            elseif item.clip.dict == clip.dict and item.clip.anim == clip.anim then
                return nil, 'O mesmo clipe não pode tocar duas vezes ao mesmo tempo no ped.'
            end
        end
        local slot = clip.flag & 32
        if active[slot] then slot = 32 - slot end
        if active[slot] then return nil, 'Use até dois clipes simultâneos no ped ou encerre as animações anteriores.' end
        local item = { clip = clip, flag = (clip.flag & ~32) | slot, finish = clip.at + clip.length }
        active[slot] = item
        plan[#plan + 1] = item
    end
    local concurrent, lastFinish = false, 0
    for _, item in ipairs(plan) do
        if item.finish > item.clip.at then
            concurrent = concurrent or item.clip.at < lastFinish - 0.000001
            lastFinish = math.max(lastFinish, item.finish)
        end
    end
    return plan, nil, concurrent
end

function schema.normalize(input, clipDuration)
    if type(input) ~= 'table' or (input.version ~= 1 and input.version ~= 2) or type(input.tracks) ~= 'table' or #input.tracks > 16 then
        return nil, 'Use até 16 trilhas de roteiro.'
    end
    local clipsMode = input.version == 2
    local first, last = bounded(input.start, 0, 600), bounded(input.finish, 0.01, clipsMode and 86400 or 600)
    local rate = schema.rate(input.rate)
    if not first or not last or last - first < 0.01 or (clipDuration and last > clipDuration + 0.005) then
        return nil, 'Informe um trecho válido dentro da duração do clipe.'
    end
    if not rate then return nil, 'A velocidade do roteiro deve ficar entre 0,1× e 8,9×.' end
    local output = { version = input.version, start = first, finish = last, rate = rate, tracks = {} }
    local clipIds = {}
    local function channel(value)
        local n = bounded(value, 1, 48)
        if n and n % 1 == 0 then return n end
    end
    output.rowCount = channel(input.rowCount)
    if clipsMode and input.scenes ~= nil then
        if type(input.scenes) ~= 'table' or #input.scenes > 24 then return nil, 'Use até 24 cenários.' end
        output.scenes = {}
        for _, item in ipairs(input.scenes) do
            local start = type(item) == 'table' and bounded(item.start, 0, last)
            local finish = start and bounded(item.finish, start + 0.019999, last)
            if not finish then return nil, 'Confira o intervalo do cenário.' end
            local hour = bounded(item.hour, 0, 23)
            if item.hour ~= nil and not hour then return nil, 'Hora do cenário inválida.' end
            output.scenes[#output.scenes + 1] = {
                start = start, finish = finish, row = channel(item.row) or 1, hour = hour,
                color = type(item.color) == 'string' and item.color:match('^#%x%x%x%x%x%x$') or '#24c848',
                backdrop = item.backdrop == true, weather = identifier(item.weather) or '',
                preset = identifier(item.preset) or '',
            }
        end
    end
    local eventLanes = {}
    if input.eventLanes ~= nil then
        if type(input.eventLanes) ~= 'table' or #input.eventLanes > 16 then return nil, 'Use até 16 trilhas de eventos.' end
        output.eventLanes = {}
        for _, lane in ipairs(input.eventLanes) do
            local id = type(lane) == 'table' and identifier(lane.id)
            if not id or eventLanes[id] then return nil, 'Use IDs válidos e únicos nas trilhas de eventos.' end
            local label = type(lane.label) == 'string' and #lane.label <= 80 and utf8.len(lane.label) and lane.label or id
            eventLanes[id] = true
            output.eventLanes[#output.eventLanes + 1] = { id = id, row = channel(lane.row), label = label ~= '' and label or id }
        end
    end
    if clipsMode then
        if first ~= 0 or type(input.clips) ~= 'table' or (#input.clips == 0 and #input.tracks == 0 and #(output.scenes or {}) == 0) or #input.clips > 24 then
            return nil, 'Adicione de 1 a 24 clipes à trilha de animação.'
        end
        output.clips = {}
        for _, clip in ipairs(input.clips) do
            if type(clip) ~= 'table' then return nil, 'Clipe inválido.' end
            local dict, anim = identifier(clip.dict), identifier(clip.anim)
            local at, length = bounded(clip.at, 0, last), bounded(clip.length, 0.02, last)
            local trim, speed = bounded(clip.trim, 0, 600), schema.rate(clip.rate)
            local lane = channel(clip.lane or 1)
            if not lane or lane % 1 ~= 0 then return nil, 'Escolha uma trilha de animação de 1 a 48.' end
            local flag = bounded(clip.flag, 0, 2147483647)
            local blendIn, blendOut = bounded(clip.blendIn, -100, 100), bounded(clip.blendOut, -100, 100)
            if not dict or not anim or not at or not length or not trim or not speed or not flag or flag % 1 ~= 0
                or not blendIn or not blendOut or at + length > last + 0.001 then
                return nil, 'Confira posição, duração, recorte e velocidade do clipe.'
            end
            local clipId = identifier(clip.clipId)
            if clipId then
                if clipIds[clipId] then return nil, 'ID de clipe repetido.' end
                clipIds[clipId] = clipId
            end
            output.clips[#output.clips + 1] = { clipId = clipId, dict = dict, anim = anim, at = at, length = length,
                trim = trim, sourceDuration = bounded(clip.sourceDuration, 0.001, 600), rate = speed, flag = flag, blendIn = blendIn, blendOut = blendOut,
                lane = lane, cutPrevious = clip.cutPrevious == true, order = #output.clips + 1 }
        end
        table.sort(output.clips, function(a, b)
            if a.at ~= b.at then return a.at < b.at end
            if a.lane ~= b.lane then return a.lane < b.lane end
            return a.order < b.order
        end)
        for _, clip in ipairs(output.clips) do clip.order = nil end
        local plan, reason = schema.clipPlan(output.clips)
        if not plan then return nil, reason end
    end
    local lookup, impacts, count = {}, {}, 0
    for index, track in ipairs(input.tracks) do
        local kind = type(track) == 'table' and track.kind
        local id = kind and identifier(track.id)
        if not actions[kind] or not id or lookup[id] or type(track.events) ~= 'table' then
            return nil, ('Trilha %d inválida ou com identificador repetido.'):format(index)
        end
        local name = type(track.label) == 'string' and track.label or id
        if #name > 80 then return nil, 'O nome da trilha deve ter até 80 caracteres.' end
        local row = { id = id, row = channel(track.row), kind = kind, label = name, events = {} }
        local function invalid(message) return nil, ('%s — %s'):format(name, message) end

        if kind == 'prop' then
            if track.exclusive ~= nil and type(track.exclusive) ~= 'boolean' then
                return invalid('A opção Prop exclusivo deve estar marcada ou desmarcada.')
            end
            row.exclusive = track.exclusive ~= false
            row.nativeWeapon = track.nativeWeapon == true
            row.model = identifier(track.model) or (row.nativeWeapon and "")
            row.boneId = bounded(track.boneId, 0, 65535)
            row.rotationOrder = bounded(track.rotationOrder, 0, 5)
            row.offset = vector(track.offset, 20)
            row.rotation = vector(track.rotation, 360)
            if not row.model or not row.boneId or not row.rotationOrder or not row.offset or not row.rotation
                or row.boneId % 1 ~= 0 or row.rotationOrder % 1 ~= 0 then
                return invalid('Selecione um prop do editor ou confira modelo, osso e transformação.')
            end
        else
            row.asset, row.effect = identifier(track.asset), identifier(track.effect)
            row.scale = bounded(track.scale, 0.05, 10)
            row.anchor = track.anchor
            row.target = identifier(track.target)
            if row.anchor == 'prop' and track.propTrigger ~= nil then
                local trigger = track.propTrigger
                if trigger ~= 'launch' and trigger ~= 'ground' and trigger ~= 'wall' and trigger ~= 'any' then
                    return invalid('Selecione a condição da partícula no prop.')
                end
                row.propTrigger = trigger
                row.impactDelayMs = bounded(track.impactDelayMs or 0, 0, 30000)
                if not row.impactDelayMs or row.impactDelayMs % 1 ~= 0 then
                    return invalid('Informe um atraso de impacto entre 0 e 30.000 ms.')
                end
                row.impactWaitMs = bounded(track.impactWaitMs or 5000, 1, 30000)
                if not row.impactWaitMs or row.impactWaitMs % 1 ~= 0 then
                    return invalid('Informe um limite de impacto entre 1 e 30.000 ms.')
                end
            end
            row.loop = track.loop == true
            row.seconds = bounded(track.seconds, 0, 30)
            row.boneId = bounded(track.boneId, 0, 65535)
            row.offset = vector(track.offset, 20)
            row.rotation = vector(track.rotation, 360)
            if row.anchor ~= 'none' and (not row.asset or not row.effect) then
                return invalid('Selecione um preset ou preencha o banco e o nome do efeito.')
            end
            if not row.scale or not row.seconds or not row.boneId
                or row.boneId % 1 ~= 0 or not row.offset or not row.rotation
                or (row.anchor ~= 'none' and row.anchor ~= 'ped' and row.anchor ~= 'prop' and row.anchor ~= 'impact') then
                return invalid('Confira banco, efeito, âncora, escala, osso e transformação da partícula.')
            end
            if row.anchor ~= 'none' and not row.propTrigger and row.loop and row.seconds == 0 and not (clipsMode and type(track.blocks) == 'table' and #track.blocks > 0) then
                local hasStop = false
                for _, event in ipairs(track.events) do
                    if type(event) == 'table' and event.action == 'stop' then hasStop = true end
                end
                if not hasStop then return invalid('Defina a duração ou adicione um evento de parada ao efeito contínuo.') end
            end
        end

        if clipsMode and track.blocks ~= nil then
            if type(track.blocks) ~= 'table' or #track.blocks > 24 then return invalid('Use até 24 blocos por trilha.') end
            row.blocks = {}
            for _, block in ipairs(track.blocks) do
                if type(block) ~= 'table' then return invalid('Bloco inválido.') end
                count = count + 2
                local start = bounded(block.start, 0, last)
                local finish = block.followEnd == true and last or bounded(block.finish, 0, last)
                if count > 96 or not start or not finish or finish - start < 0.019999 then
                    return invalid('Confira o início e o fim do bloco e o limite de eventos.')
                end
                local b = { clipId = clipIds[block.clipId], row = channel(block.row), start = start, finish = finish, followEnd = block.followEnd == true }
                if kind == 'prop' then
                    local ending = block.ending
                    if ending ~= 'detach' and ending ~= 'remove' and ending ~= 'throw' then
                        return invalid('Escolha soltar, apagar ou arremessar no fim do bloco.')
                    end
                    b.ending = ending
                    if ending == "detach" then impacts[id] = true end
                    if ending == 'throw' then
                        b.speed, b.lift, b.timeout = bounded(block.speed, -100, 100), bounded(block.lift, -100, 100), bounded(block.timeout, 0.5, 30)
                        b.surface, b.cut = block.surface, block.cut == true
                        b.endSceneOnImpact = block.endSceneOnImpact == true
                        if not b.speed or not b.lift or not b.timeout or (b.surface ~= 'any' and b.surface ~= 'wall' and b.surface ~= 'ground') then
                            return invalid('Confira as opções de arremesso (horizontal −100 a 100 m/s, vertical −100 a 100 m/s, espera 0,5 a 30 s).')
                        end
                        impacts[id] = true
                    end
                end
                row.blocks[#row.blocks + 1] = b
            end
            table.sort(row.blocks, function(a, b) return a.start < b.start end)
            for i = 2, #row.blocks do
                if row.blocks[i].start < row.blocks[i - 1].finish then return invalid('Separe os blocos sobrepostos.') end
            end
        end
        for _, event in ipairs(track.events) do
            count = count + 1
            if count > 96 or type(event) ~= 'table' or not actions[kind][event.action] then
                return invalid('Confira as ações e use até 96 eventos no roteiro.')
            end
            local action, trigger = event.action, event.trigger
            if action == 'throw' and trigger ~= 'time' then
                return invalid('Arremessar precisa de um segundo no roteiro. O impacto é o resultado do arremesso.')
            end
            if action == "detach" and trigger == "time" then impacts[id] = true end
            local e = { clipId = clipIds[event.clipId], action = action, trigger = trigger, row = channel(event.row) }
            if event.lane ~= nil then
                e.lane = identifier(event.lane)
                if not e.lane or not eventLanes[e.lane] then return invalid('Selecione uma trilha de eventos válida.') end
            end
            if trigger == 'time' then
                e.time = bounded(event.time, first, last)
                if event.finish ~= nil then
                    e.finish = e.time and bounded(event.finish, e.time + 0.019999, last)
                    if not e.finish then return invalid('Confira o fim do bloco de evento.') end
                end
            elseif trigger == 'impact' then
                e.time, e.source = bounded(event.time, 0, 30), identifier(event.source)
                if event.windowStart ~= nil or event.windowFinish ~= nil then
                    e.windowStart = bounded(event.windowStart, first, last)
                    e.windowFinish = bounded(event.windowFinish, first, last)
                    e.surface, e.repeatHits = event.surface or 'any', event.repeatHits ~= false
                    if not e.windowStart or not e.windowFinish or e.windowFinish - e.windowStart < 0.019999
                        or (e.surface ~= 'any' and e.surface ~= 'wall' and e.surface ~= 'ground') then
                        return invalid('Confira o intervalo e a superfície do impacto.')
                    end
                end
                if not e.source then return invalid('Selecione o prop que dispara o impacto.') end
            end
            if not e.time then return invalid('Posicione o evento dentro do trecho ou defina o atraso após o impacto.') end
            if action == 'spawn' then
                e.location = event.location
                if e.location ~= 'ground' and e.location ~= 'impact' then return invalid('Selecione onde o prop será criado.') end
                if e.location == 'impact' and trigger ~= 'impact' then return invalid('Para criar no impacto, use o gatilho de impacto.') end
                e.seconds = bounded(event.seconds, 0, 30)
                if not e.seconds then return invalid('A duração do prop deve ficar entre 0 e 30 segundos.') end
            elseif action == 'throw' then
                e.speed = bounded(event.speed, -100, 100)
                e.lift = bounded(event.lift, -100, 100)
                e.timeout = bounded(event.timeout, 0.5, 30)
                e.surface = event.surface
                e.cut = event.cut == true
                e.endSceneOnImpact = event.endSceneOnImpact == true
                if not e.speed or not e.lift or not e.timeout or (e.surface ~= 'any' and e.surface ~= 'ground' and e.surface ~= 'wall') then
                    return invalid('Confira velocidade e superfície (horizontal −100 a 100 m/s, vertical −100 a 100 m/s, espera 0,5 a 30 s).')
                end
                impacts[id] = true
            end
            row.events[#row.events + 1] = e
        end
        lookup[id], output.tracks[index] = row, row
    end
    for _, row in ipairs(output.tracks) do
        if row.kind == 'fx' and row.anchor == 'prop' and (not lookup[row.target] or lookup[row.target].kind ~= 'prop') then
            return nil, ('%s — selecione uma trilha de prop para a partícula.'):format(row.label)
        end
        for _, event in ipairs(row.events) do
            if event.trigger == 'impact' and not impacts[event.source] then
                return nil, ('%s — o gatilho precisa apontar para uma trilha de prop com Soltar ou Arremessar.'):format(row.label)
            end
        end
    end
    return output
end

function schema.schedule(sequence, trigger, source)
    local list = {}
    local function add(track, event, orderType)
        list[#list + 1] = { track = track, event = event, order = #list + 1, orderType = orderType or 1 }
    end
    for _, track in ipairs(sequence.tracks) do
        if trigger == 'time' and track.anchor ~= 'none' and track.anchor ~= 'impact' and not track.propTrigger then
            for _, block in ipairs(track.blocks or {}) do
                add(track, { action = track.kind == 'prop' and 'attach' or 'start', time = block.start, useBlock = true }, track.kind == 'fx' and 4 or 2)
                add(track, { action = track.kind == 'prop' and block.ending or 'stop', time = block.finish,
                    speed = block.speed, lift = block.lift, timeout = block.timeout, surface = block.surface, cut = block.cut,
                    endSceneOnImpact = block.endSceneOnImpact }, 0)
            end
        end
        for _, event in ipairs(track.events) do
            if track.anchor ~= 'none' and event.trigger == trigger and event.source == source
                and (not track.propTrigger or event.action == 'stop')
                and (track.anchor ~= 'impact' or trigger == 'impact' or event.action == 'stop') then
                -- A release marker on the opening edge runs after the block attaches the prop.
                local orderType = event.action == 'start' and 4
                    or (trigger == 'time' and (event.action == 'detach' and 3 or event.action == 'throw' and 4) or nil)
                add(track, event, orderType)
                if trigger == 'time' and event.finish then
                    local ending = event.action == 'attach' and 'detach' or event.action == 'spawn' and 'remove'
                    if ending then
                        add(track, { action = ending, time = event.finish, ends = event }, 0)
                    end
                end
            end
        end
    end
    table.sort(list, function(a, b)
        if a.event.time == b.event.time then
            if a.orderType ~= b.orderType then return a.orderType < b.orderType end
            return a.order < b.order
        end
        return a.event.time < b.event.time
    end)
    return list
end
