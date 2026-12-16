AnimateSequence = {}
local runtime = AnimateSequence
local schema = AnimateSequenceSchema
local streaming = pr_lib.fivem.streaming
local active
local pose

local function vec(p)
    return vector3(p.x, p.y, p.z)
end

local function actionLog(run, level, message)
    if run.preview then
        SendNUIMessage({ action = 'debugLog', level = level, message = message })
    end
    if level ~= 'info' then print('[pr_animateConfig] ' .. message) end
end

local function animationDebug(run, message)
    if not Config or not Config.Debug then return end
    actionLog(run, 'info', message)
    print('[pr_animateConfig:anim] ' .. message)
end

local function playingClip(ped, clip)
    local playing = IsEntityPlayingAnim(ped, clip.dict, clip.anim, 3)
    return playing == true or playing == 1
end

local function observeClipStart(run, clip, state, now)
    local phase = GetEntityAnimCurrentTime(run.ped, clip.dict, clip.anim)
    if phase < 0.0 then
        state.motionAt = state.motionAt or now
        if now - state.motionAt >= 1000 then error('A pose do clipe não ficou disponível: ' .. clip.anim) end
        return false
    end
    if state.observed == nil then
        state.observed, state.motionAt = phase, now
        animationDebug(run, ('Tarefa ativa: %s/%s, fase %.5f.'):format(clip.dict, clip.anim, phase))
        return false
    end
    if math.abs(phase - state.observed) <= 0.0001 then
        if now - state.motionAt >= 1000 then
            error(('O clipe da trilha %d não avançou no ped: %s (%s, flag %d, fase %.5f, salto %s).')
                :format(clip.lane or 1, clip.anim, clip.dict, state.flag, phase, tostring(state.jumped == true)))
        end
        return false
    end
    if state.seek and not state.jumped then
        -- Let the task evaluate consecutive poses before asking it to jump.
        state.seekSamples = (state.seekSamples or 0) + 1
        state.observed, state.motionAt = phase, now
        if state.seekSamples < 2 then return false end
        SetEntityAnimCurrentTime(run.ped, clip.dict, clip.anim, state.phase)
        state.jumped = true
        state.observed, state.motionAt = GetEntityAnimCurrentTime(run.ped, clip.dict, clip.anim), now
        animationDebug(run, ('Salto após primeiro avanço: %s, destino %.5f, fase lida %.5f.')
            :format(clip.anim, state.phase, state.observed))
        return false
    end
    state.observed, state.motionAt = phase, now
    if not state.advanced then
        animationDebug(run, ('Pose em movimento: %s, fase %.5f.'):format(clip.anim, phase))
    end
    state.advanced = true
    return true
end

local function stopEffect(run, id)
    local effect = run.effects[id]
    if not effect then return end
    if effect.handle then StopParticleFxLooped(effect.handle, false) end
    run.effects[id] = nil
end

local function stopTask(ped, clip, weaponPlayback)
    if not DoesEntityExist(ped) then return end
    if weaponPlayback and not playingClip(ped, clip) then return end
    local exitSpeed = weaponPlayback and 2.0 or math.abs(tonumber(clip.blendOut) or 8.0)
    if not weaponPlayback and exitSpeed % 1 == 0 then exitSpeed = exitSpeed + 0.1 end
    StopAnimTask(ped, clip.dict, clip.anim, exitSpeed)
end

local function stopClip(run)
    for item in pairs(run.layerTasks or {}) do
        stopTask(run.ped, item.clip, run.weaponPlayback)
        run.layerTasks[item] = nil
    end
    if not run.clipActive then return end
    run.clipActive = false
    stopTask(run.ped, run.clip, run.weaponPlayback)
end

local function layerPhase(clip, duration, time)
    return math.max(0.0, math.min(0.9999, (clip.trim + (time - clip.at) * clip.rate) / duration))
end

local function startLayerTask(run, item, duration, time, now, seek)
    local clip = item.clip
    local weaponTask = run.weaponPlayback and math.ceil(math.max(0.05, item.finish - time) * 1000) + 180
    TaskPlayAnim(run.ped, clip.dict, clip.anim, math.abs(clip.blendIn) * 1.0, weaponTask and -2.0 or math.abs(clip.blendOut) * 1.0,
        weaponTask or -1, item.flag, 0.0, false, false, false)
    run.layerTasks[item] = {
        flag = item.flag, deadline = now + 1500,
        phase = layerPhase(clip, duration, time), seek = seek or clip.trim > 0.001, rate = 1.0,
    }
    animationDebug(run, ('TaskPlayAnim em camada: trilha %d, %s/%s, flag %d, cursor %.3fs.')
        :format(clip.lane, clip.dict, clip.anim, item.flag, time))
end

local function updateLayerTasks(run, time, now)
    local waiting = false
    for item, task in pairs(run.layerTasks) do
        local clip = item.clip
        local playing = playingClip(run.ped, clip)
        if time >= item.finish then
            stopTask(run.ped, clip, run.weaponPlayback)
            run.layerTasks[item] = nil
        elseif playing then
            task.ready = true
            local rate = schema.safeSpeed(clip.rate * (run.transportRate or 1))
            if rate ~= task.rate then
                SetEntityAnimSpeed(run.ped, clip.dict, clip.anim, rate)
                task.rate = rate
            end
            if task.hold ~= nil and task.advanced then
                SetEntityAnimCurrentTime(run.ped, clip.dict, clip.anim, task.hold)
            elseif not task.advanced then
                waiting = not observeClipStart(run, clip, task, now) or waiting
            else
                observeClipStart(run, clip, task, now)
            end
        elseif (task.ready and time < item.finish - 0.05) or (not task.ready and now >= task.deadline) then
            error('O clipe da trilha ' .. clip.lane .. ' foi interrompido ou não iniciou: ' .. clip.anim)
        else
            waiting = waiting or not task.ready
        end
    end
    return waiting
end

local function removeProp(run, id)
    local prop = run.props[id]
    if not prop then return end
    for fxId, effect in pairs(run.effects) do
        if effect.target == id then stopEffect(run, fxId) end
    end
    if DoesEntityExist(prop.entity) then
        if prop.recordsCollisions then SetEntityRecordsCollisions(prop.entity, false) end
        if prop.external then
            if prop.attached and IsEntityAttachedToEntity(prop.entity, run.ped)
                and (not NetworkGetEntityIsNetworked(prop.entity) or NetworkHasControlOfEntity(prop.entity)) then
                DetachEntity(prop.entity, false, false)
            end
        elseif prop.borrowed then
            if prop.attached then DetachEntity(prop.entity, false, false) end
            FreezeEntityPosition(prop.entity, true)
            SetEntityCollision(prop.entity, false, false)
            SetEntityVisible(prop.entity, false, false)
        else
            if run.preview then SetEntityVisible(prop.entity, false, false) end
            DeleteEntity(prop.entity)
        end
    end
    run.props[id] = nil
end

function runtime.stop(reason)
    local run = active
    if not run then return false end
    active = nil
    if run.previousScene then runtime.restoreScene(run) end
    if run.weaponPlayback then
        animationDebug(run, ('Fim %s: %s, cursor %.3fs.'):format(run.weaponPlayback, reason or 'cancelled', run.phase or 0))
    end
    stopClip(run)
    if run.nativeWeapon and run.weaponPlayback ~= 'holster' and DoesEntityExist(run.ped) and GetSelectedPedWeapon(run.ped) == run.nativeWeapon then
        SetPedCurrentWeaponVisible(run.ped, true, false, false, false)
    end
    for id in pairs(run.effects) do stopEffect(run, id) end
    for id in pairs(run.props) do removeProp(run, id) end
    for _, prop in ipairs(run.hiddenEditorProps or {}) do
        if DoesEntityExist(prop.entity) then SetEntityVisible(prop.entity, prop.visible ~= false, false) end
    end
    for model in pairs(run.models) do SetModelAsNoLongerNeeded(model) end
    for dict in pairs(run.dictionaries) do RemoveAnimDict(dict) end
    -- The PTFX asset bank may also be in use by other resources. Stop our handles only.
    local result = { reason = reason or 'cancelled', impact = run.lastImpact, cutTrack = run.cutTrack, previewProps = run.previewProps }
    if run.onFinish then
        local ok, err = pcall(run.onFinish, result)
        if not ok then print(('[pr_animateConfig] Retorno do roteiro: %s'):format(err)) end
    end
    return true
end

local function applySpeed(run)
    if run.clipActive then
        local rate = schema.safeSpeed(run.clipRate * run.transportRate)
        if rate ~= run.appliedRate then
            SetEntityAnimSpeed(run.ped, run.clip.dict, run.clip.anim, rate)
            run.appliedRate = rate
        end
    end
end

function runtime.leavePaused()
    if not active or not active.preview or not active.pauseAt or active.resumeRequested then return false end
    return runtime.stop('editing')
end

function runtime.transport(action, value)
    local run = active
    if not run or not run.preview then return false end
    local now = GetGameTimer()
    if action == 'rate' then
        local rate = tonumber(value)
        if not rate or rate < 0.25 or rate > 3.5 or rate ~= rate then return false end
        run.transportRate = rate
        if not run.pauseAt then applySpeed(run) end
    elseif action == 'pause' and not run.pauseAt then
        if run.startingClip then return false end
        for _, task in pairs(run.layerTasks or {}) do
            if not task.advanced then return false end
        end
        if run.clipActive then
            if run.editor then
                local ok, phase = run.editor.pause()
                if not ok then return false end
                run.pausedPhase = phase
            else
                run.pausedPhase = GetEntityAnimCurrentTime(run.ped, run.clip.dict, run.clip.anim)
            end
        end
        run.pauseAt = now
        for item, task in pairs(run.layerTasks or {}) do
            local clip = item.clip
            task.hold = task.ready and GetEntityAnimCurrentTime(run.ped, clip.dict, clip.anim) or task.phase
        end
        for _, prop in pairs(run.props) do
            if not prop.attached and DoesEntityExist(prop.entity) then
                prop.pausedVelocity = GetEntityVelocity(prop.entity)
                FreezeEntityPosition(prop.entity, true)
            end
        end
    elseif action == 'resume' and run.pauseAt then
        if run.resuming or run.resumeRequested then return false end
        run.resumeRequested = true
        return true
    elseif action ~= 'pause' and action ~= 'resume' then
        return false
    end
    return true, run.phase
end

local function ensureProp(run, track, position)
    local current = run.props[track.id]
    local external = run.externalProps and run.externalProps[track.id]
    if external then
        if not DoesEntityExist(external) or (NetworkGetEntityIsNetworked(external) and not NetworkHasControlOfEntity(external)) then
            error('Prop externo indisponível ou sem controle: ' .. track.label)
        end
        if current then return current end
        current = { entity = external, external = true }
        run.props[track.id] = current
        return current
    end
    if current and DoesEntityExist(current.entity) then return current end
    local original = run.previewProps and run.previewProps[track.id]
    local borrowed = original and DoesEntityExist(original.entity)
    local entity = borrowed and original.entity
        or CreateObjectNoOffset(joaat(track.model), position.x, position.y, position.z, not run.preview, not run.preview, false)
    if entity == 0 or not DoesEntityExist(entity) then error('Não foi possível criar o prop ' .. track.label) end
    if run.preview and not borrowed then SetEntityAsMissionEntity(entity, true, true) end
    current = { entity = entity, borrowed = borrowed }
    run.props[track.id] = current
    return current
end

local function existingProp(run, track)
    local prop = run.props[track.id]
    if not prop or not DoesEntityExist(prop.entity) then error('Crie ou anexe primeiro o prop ' .. track.label) end
    return prop
end

local function sameAttachment(track, original)
    if original.boneId ~= track.boneId or original.rotOrder ~= track.rotationOrder then return false end
    for _, axis in ipairs({ 'x', 'y', 'z' }) do
        if math.abs(track.offset[axis] - original.offset[axis]) > 0.0001
            or math.abs(track.rotation[axis] - original.rot[axis]) > 0.0001 then return false end
    end
    return true
end

local function keepsEditorAttachment(run, track, prop)
    if not prop.borrowed then return false end
    local original = run.previewProps[track.id]
    return sameAttachment(track, original) and IsEntityAttachedToEntity(prop.entity, run.ped)
end

local function activatePropPhysics(entity)
    local point = GetEntityCoords(entity)
    RequestCollisionAtCoord(point.x, point.y, point.z)
    FreezeEntityPosition(entity, false)
    SetEntityCompletelyDisableCollision(entity, false, true)
    SetEntityCollision(entity, true, true)
    SetEntityDynamic(entity, true)
    SetEntityHasGravity(entity, true)
    SetEntityRecordsCollisions(entity, true)
    ActivatePhysics(entity)
end

local function propAction(run, track, e, impact)
    local action = e.action
    if track.nativeWeapon then
        local weapon = run.nativeWeapon
        if weapon and GetSelectedPedWeapon(run.ped) == weapon then
            if action == 'attach' or action == 'spawn' then
                SetPedCurrentWeaponVisible(run.ped, true, false, false, false)
                if run.onWeaponVisible then run.onWeaponVisible() end
            elseif (action == 'detach' or action == 'remove') and run.weaponPlayback ~= 'draw' then
                SetPedCurrentWeaponVisible(run.ped, false, false, false, false)
            end
        end
        return
    end
    if e.ends and (not run.props[track.id] or run.props[track.id].actionWindow ~= e.ends) then return end
    if action == 'remove' then
        removeProp(run, track.id)
        return
    end
    if action == 'spawn' then
        local point
        if e.location == 'impact' then
            point = impact.coords + impact.normal * 0.08
        else
            local front = GetOffsetFromEntityInWorldCoords(run.ped, 0, 0.8, 0)
            local found, ground = GetGroundZFor_3dCoord(front.x, front.y, front.z + 0.5, false)
            point = vector3(front.x, front.y, (found and ground or front.z) + 0.1)
        end
        removeProp(run, track.id)
        local prop = ensureProp(run, track, point)
        if prop.borrowed then
            DetachEntity(prop.entity, false, false)
            SetEntityCoordsNoOffset(prop.entity, point.x, point.y, point.z, false, false, false)
            FreezeEntityPosition(prop.entity, false)
            SetEntityCollision(prop.entity, true, true)
        end
        SetEntityVisible(prop.entity, true, false)
        SetEntityHeading(prop.entity, GetEntityHeading(run.ped))
        if e.location == 'ground' or impact.normal.z > 0.45 then PlaceObjectOnGroundProperly(prop.entity) end
        prop.actionWindow = e.finish and e or nil
        prop.expires = not e.finish and e.seconds > 0 and GetGameTimer() + e.seconds * 1000 or nil
        return
    end
    if action == 'attach' then
        local pos, rot = track.offset, track.rotation
        local bone = GetPedBoneIndex(run.ped, track.boneId)
        if bone < 0 then error('Osso inválido para ' .. track.label) end
        local prop = ensureProp(run, track, GetEntityCoords(run.ped))
        if not keepsEditorAttachment(run, track, prop) then
            if not prop.external then
                FreezeEntityPosition(prop.entity, false)
                SetEntityCollision(prop.entity, false, false)
            end
            AttachEntityToEntity(prop.entity, run.ped, bone, pos.x, pos.y, pos.z, rot.x, rot.y, rot.z,
                true, true, false, true, track.rotationOrder, true)
        end
        if not prop.external then SetEntityVisible(prop.entity, true, false) end
        if prop.recordsCollisions then
            SetEntityRecordsCollisions(prop.entity, false)
            prop.recordsCollisions = nil
        end
        prop.actionWindow = e.finish and e or nil
        prop.expires, prop.flight, prop.attached = nil, nil, true
        return
    end
    local prop = run.props[track.id]
    if action == 'detach' and (not prop or not prop.attached or not DoesEntityExist(prop.entity)) then return end
    prop = existingProp(run, track)
    if prop.external then
        removeProp(run, track.id)
        return
    end
    local wasAttached = prop.attached
    if wasAttached then DetachEntity(prop.entity, true, true) end
    prop.attached, prop.actionWindow = false, nil
    activatePropPhysics(prop.entity)
    prop.recordsCollisions = true
    local now = GetGameTimer()
    local flight = {
        label = track.label, began = now, previous = GetEntityCoords(prop.entity), windowEnd = e.finish,
        impacts = schema.schedule(run.sequence, 'impact', track.id), fired = {},
        contactFx = {}, contactSeen = {}, lastHit = {},
    }
    for _, fx in ipairs(run.sequence.tracks) do
        if fx.propTrigger and fx.target == track.id and run.ptfx[fx.asset] then
            flight.contactFx[#flight.contactFx + 1] = fx
        end
    end
    prop.flight = flight
    if action == 'detach' then
        actionLog(run, 'info', ('Soltar "%s" aos %.3f s: objeto %s.'):format(track.label, e.time, prop.entity))
        flight.release = true
        SetEntityVelocity(prop.entity, 0.0, 0.0, -0.35)
        if run.preview then run.showDropUntil = GetGameTimer() + 900 end
    elseif action == 'throw' then
        local direction = GetEntityForwardVector(run.ped)
        flight.settings, flight.monitorImpact = e, true
        flight.launch = vector3(direction.x * e.speed, direction.y * e.speed, e.lift)
        actionLog(run, 'info', ('Arremesso em %.3f s (%s): frente %.2f m/s, vertical %.2f m/s, espera %.1f s, encerrar no impacto: %s.')
            :format(e.time, track.label, e.speed, e.lift, e.timeout, e.endSceneOnImpact and 'sim' or 'não'))
        prop.expires = nil
    end
end

local splash = 'water_splash_obj_in'
local oldSplash = 'ent_amb_rapid_dir_splash'

local function startParticle(track, target, point)
    local offset, rot = track.offset, track.rotation
    local isWaterSplash = track.asset == 'core' and (track.effect == oldSplash or track.effect == splash)
    if not track.loop and isWaterSplash and target and track.anchor == 'prop' then
        point = GetOffsetFromEntityInWorldCoords(target, offset.x, offset.y, offset.z)
        target, offset = nil, { x = 0.0, y = 0.0, z = 0.0 }
    end
    local function start(effect)
        UseParticleFxAsset(track.asset)
        if track.loop then
            if target and track.anchor == 'ped' then
                return StartParticleFxLoopedOnEntityBone(effect, target, offset.x, offset.y, offset.z,
                    rot.x, rot.y, rot.z, GetPedBoneIndex(target, track.boneId), track.scale, false, false, false)
            elseif target then
                return StartParticleFxLoopedOnEntity(effect, target, offset.x, offset.y, offset.z,
                    rot.x, rot.y, rot.z, track.scale, false, false, false)
            end
            local p = point + vec(offset)
            return StartParticleFxLoopedAtCoord(effect, p.x, p.y, p.z, rot.x, rot.y, rot.z,
                track.scale, false, false, false, false)
        elseif target and track.anchor == 'prop' then
            return StartParticleFxNonLoopedOnEntity(effect, target, offset.x, offset.y, offset.z,
                rot.x, rot.y, rot.z, track.scale, false, false, false)
        end
        local p = target and GetPedBoneCoords(target, track.boneId, offset.x, offset.y, offset.z)
            or (point + vec(offset))
        return StartParticleFxNonLoopedAtCoord(effect, p.x, p.y, p.z, rot.x, rot.y, rot.z,
            track.scale, false, false, false)
    end

    local result = start(track.effect)
    if not track.loop and (result == false or not result or result == 0)
        and isWaterSplash and track.effect == oldSplash then
        result = start(splash)
    end
    if result == false or not result or result == 0 then
        error(('O GTA recusou o efeito %s do banco %s no modo %s.'):format(track.effect, track.asset,
            track.loop and 'contínuo' or 'disparo único'))
    end
    return result
end

function runtime.previewParticle(track, resolve, isValid, onError)
    local cancelled, handle = false, nil
    local function stop()
        cancelled = true
        if handle then StopParticleFxLooped(handle, false); handle = nil end
    end
    CreateThread(function()
        local ok, reason = pcall(function()
            local loaded = streaming.requestPtfxAsset(track.asset, 1800)
            if cancelled or not isValid() then return end
            if loaded ~= true and loaded ~= 1 then error('Banco de partículas indisponível: ' .. track.asset) end
            repeat
                local settings, target, point = resolve(track)
                if not settings then error('Posicione o cursor onde o prop da âncora está visível.') end
                local result = startParticle(settings, target, point)
                if settings.loop then handle = result end
                local deadline = GetGameTimer() + 850
                repeat
                    Wait(50)
                until cancelled or not isValid() or (not handle and GetGameTimer() >= deadline)
            until cancelled or not isValid()
        end)
        local report = not cancelled and isValid()
        stop()
        if not ok and report then onError(tostring(reason):match(':%d+: (.+)$') or tostring(reason)) end
    end)
    return stop
end

local function fxWindow(track, phase)
    for _, block in ipairs(track.blocks or {}) do
        if phase >= block.start and phase < block.finish then return block end
    end
end

local function effectAction(run, track, e, impact)
    local window = e.window or (e.finish and { finish = e.finish })
    if impact and track.anchor == 'impact' and e.action == 'start' and track.blocks and #track.blocks > 0 then
        window = fxWindow(track, impact.phase)
        if not window or run.phase >= window.finish then return end
    end
    if e.windowFinish then window = { finish = math.min(e.windowFinish, window and window.finish or e.windowFinish) } end
    stopEffect(run, track.id)
    if e.action == 'stop' or not run.ptfx[track.asset] then return end
    local target, point
    if impact and (track.anchor == 'impact' or (track.propTrigger and not track.loop)) then point = impact.coords
    elseif track.anchor == 'ped' then target = run.ped
    elseif track.anchor == 'prop' then target = existingProp(run, { id = track.target, label = track.target }).entity end
    local result = startParticle(track, target, point)
    if track.loop then
        run.effects[track.id] = { handle = result, target = target and track.anchor == 'prop' and track.target or nil,
            window = window, expires = not e.useBlock and not e.finish and track.seconds > 0 and GetGameTimer() + track.seconds * 1000 or nil }
    end
end

local actionLabels = {
    spawn = 'Criar', attach = 'Anexar', detach = 'Soltar', throw = 'Arremessar',
    remove = 'Apagar', start = 'Iniciar efeito', stop = 'Parar efeito',
}

local function executeAction(run, track, event, impact)
    local execute = track.kind == 'prop' and propAction or effectAction
    local ok, reason = pcall(execute, run, track, event, impact)
    if ok then return end

    local detail = tostring(reason):match(':%d+: (.+)$') or tostring(reason)
    local trigger = impact and 'após o impacto' or 'do roteiro'
    local message = ('Ação %s em "%s" (%.3f s %s): %s')
        :format(actionLabels[event.action], track.label, event.time, trigger, detail)
    if track.kind == 'prop' and event.action ~= 'throw' then error(message) end
    actionLog(run, 'warn', message .. ' O roteiro continua.')
end

local function advance(run, queue, cursor, time, impact)
    while queue[cursor] and queue[cursor].event.time <= time do
        local step = queue[cursor]
        executeAction(run, step.track, step.event, impact)
        cursor = cursor + 1
    end
    return cursor
end

local function onImpact(run, id, flight, coords, normal, phase)
    local impact = { coords = coords, normal = normal, track = id, phase = phase }
    run.lastImpact = impact
    actionLog(run, 'info', ('Impacto de "%s" aos %.2f s de voo em (%.2f, %.2f, %.2f).%s')
        :format(flight.label, (GetGameTimer() - flight.began) / 1000, coords.x, coords.y, coords.z,
            flight.settings.endSceneOnImpact and ' O roteiro foi configurado para encerrar no impacto.' or ''))
    if flight.settings.cut or flight.settings.endSceneOnImpact then
        for fxId in pairs(run.effects) do stopEffect(run, fxId) end
    end
    if flight.settings.endSceneOnImpact then
        run.cutTrack = flight.label
        if run.preview then run.showDropUntil = GetGameTimer() + 900 end
        stopClip(run)
        run.timelineDone = true
        run.pending = {}
        for _, prop in pairs(run.props) do prop.flight = nil end
    end
    local schedule = {}
    for _, step in ipairs(flight.impacts) do
        if not step.event.windowStart then schedule[#schedule + 1] = step end
    end
    if #schedule > 0 then
        run.pending[#run.pending + 1] = { schedule = schedule, index = 1, start = GetGameTimer(), impact = impact,
            window = flight.windowEnd and { finish = flight.windowEnd } }
    end
end

local function triggerPropFx(run, track, phase, impact, now, flightEnd)
    local block = fxWindow(track, phase)
    if not block and track.blocks and #track.blocks > 0 then return end
    local event = { action = 'start', time = phase, window = block }
    local delay = impact and track.impactDelayMs or 0
    if delay > 0 then
        run.pending[#run.pending + 1] = {
            schedule = { { track = track, event = event } }, index = 1,
            start = now, startPhase = phase, impact = impact,
            window = flightEnd and { finish = math.min(flightEnd, block and block.finish or flightEnd) } or block,
        }
        event.time = delay / 1000
    else
        executeAction(run, track, event, impact)
    end
end

local function matchesSurface(condition, surface)
    return condition == surface or (condition == 'any' and surface ~= nil)
end

local function processContact(run, id, flight, coords, normal, phase, now)
    local surface = normal.z >= 0.45 and 'ground' or (math.abs(normal.z) < 0.45 and 'wall' or nil)
    if not surface or (flight.windowEnd and phase >= flight.windowEnd)
        or flight.contactSeen[surface] or now - (flight.lastHit[surface] or -1000) < 70 then return end
    flight.contactSeen[surface], flight.lastHit[surface] = true, now
    if flight.monitorImpact and matchesSurface(flight.settings.surface, surface) then
        flight.monitorImpact = false
        onImpact(run, id, flight, coords, normal, phase)
    end
    local impact = { coords = coords, normal = normal, track = id, phase = phase }
    for _, step in ipairs(flight.impacts) do
        local e = step.event
        -- Older impact events were dispatched once by onImpact for thrown objects.
        local legacyDrop = not e.windowStart and not flight.settings
        local inWindow = e.windowStart and phase >= e.windowStart and phase < e.windowFinish
        if (legacyDrop or (inWindow and matchesSurface(e.surface, surface)))
            and (e.repeatHits or not flight.fired[e]) then
            flight.fired[e] = true
            run.lastImpact = impact
            local finish = math.min(e.windowFinish or run.sequence.finish, flight.windowEnd or run.sequence.finish)
            run.pending[#run.pending + 1] = { schedule = { step }, index = 1, start = now,
                impact = impact, window = { finish = finish }, startPhase = phase }
        end
    end
    for _, track in ipairs(flight.contactFx) do
        if matchesSurface(track.propTrigger, surface) then triggerPropFx(run, track, phase, impact, now, flight.windowEnd) end
    end
end

local function dot(a, b)
    return a.x * b.x + a.y * b.y + a.z * b.z
end

local function checkFlight(run, id, prop, now, phase)
    local flight = prop.flight
    local entity = prop.entity
    if not DoesEntityExist(entity) then
        actionLog(run, 'warn', ('O prop solto "%s" não está mais na cena.'):format(flight.label))
        prop.flight = nil
        return
    end

    if flight.launch or flight.release then
        if now <= flight.began then return end
        local point = GetEntityCoords(entity)
        if flight.launch and flight.launch.z > 0 then
            local found, ground = GetGroundZFor_3dCoord(point.x, point.y, point.z + 0.25, false)
            if found and math.abs(point.z - ground) <= 0.15 and point.z < ground + 0.13 then
                SetEntityCoordsNoOffset(entity, point.x, point.y, ground + 0.13, false, false, false)
                point = GetEntityCoords(entity)
            end
        end
        activatePropPhysics(entity)
        flight.release = nil
        if flight.launch then
            local velocity = flight.launch
            SetEntityVelocity(entity, velocity.x, velocity.y, velocity.z)
            flight.began, flight.previous, flight.launch = now, point, nil
            for _, track in ipairs(flight.contactFx) do
                if track.propTrigger == 'launch' then triggerPropFx(run, track, flight.settings.time, nil, now) end
            end
            return
        end
    end

    local elapsedMs = now - flight.began
    if flight.monitorImpact and flight.windowEnd and phase >= flight.windowEnd then
        flight.monitorImpact = false
    elseif flight.monitorImpact and elapsedMs >= flight.settings.timeout * 1000 then
        actionLog(run, 'warn', ('Sem impacto válido para "%s" após %.1f s de voo. O roteiro continua. Superfície: %s.')
            :format(flight.label, flight.settings.timeout, flight.settings.surface))
        flight.monitorImpact = false
    end
    if GetEntityCollisionDisabled(entity) then activatePropPhysics(entity) end

    local observing = flight.monitorImpact or ((flight.settings ~= nil or #flight.impacts > 0) and not run.timelineDone)
    for i = #flight.contactFx, 1, -1 do
        local track = flight.contactFx[i]
        if track.propTrigger == 'launch' then
            table.remove(flight.contactFx, i)
        elseif flight.windowEnd and phase >= flight.windowEnd then
            table.remove(flight.contactFx, i)
        elseif track.blocks and #track.blocks > 0 then
            if not run.timelineDone and phase < track.blocks[#track.blocks].finish then observing = true end
        elseif elapsedMs <= track.impactWaitMs and phase < run.sequence.finish then
            observing = true
        else
            table.remove(flight.contactFx, i)
            local hasHit = track.propTrigger == 'any' and next(flight.lastHit) or flight.lastHit[track.propTrigger]
            if phase < run.sequence.finish and not hasHit then
                actionLog(run, 'warn', ('"%s" não disparou: limite de %d ms atingido sem contato com a superfície escolhida.')
                    :format(track.label, track.impactWaitMs))
            end
        end
    end
    if not observing then
        prop.flight = nil
        return
    end

    local point, velocity = GetEntityCoords(entity), GetEntityVelocity(entity)
    if flight.settings and not flight.loggedVelocity then
        flight.loggedVelocity = true
        actionLog(run, 'info', ('Velocidade de "%s" após lançar: X %.2f, Y %.2f, Z %.2f m/s.')
            :format(flight.label, velocity.x, velocity.y, velocity.z))
        if flight.settings.lift >= 1.0 and velocity.z <= 0.0 and elapsedMs <= 150 then
            actionLog(run, 'warn', ('"%s" recebeu impulso para cima de %.2f m/s, mas a física reportou Z %.2f m/s no primeiro quadro.')
                :format(flight.label, flight.settings.lift, velocity.z))
        end
    end

    local collided = HasEntityCollidedWithAnything(entity)
    if collided and not flight.collided then
        flight.contactSeen = {}
        flight.collisionPhase = phase
    end
    flight.collided = collided
    if collided then flight.collisionAt = now end

    if flight.probe then
        local status, hit, position, normal = GetShapeTestResult(flight.probe)
        if status ~= 1 then flight.probe = nil end
        if status == 2 and (hit == true or hit == 1) then
            local before, after = dot(flight.probeVelocity, normal), dot(velocity, normal)
            if before < -0.05 then
                flight.surfaceHit = { coords = position, normal = normal, at = now }
                local crossedSurface = dot(flight.probeOrigin - position, normal) >= 0
                    and dot(point - position, normal) < -0.04 and after < -0.1
                if not collided and crossedSurface then
                    -- Restore the prop outside a surface crossed between physics updates.
                    local corrected = position + normal * 0.10
                    local rebound = (velocity - normal * after) * 0.8 - normal * (after * 0.30)
                    SetEntityCoordsNoOffset(entity, corrected.x, corrected.y, corrected.z, false, false, false)
                    activatePropPhysics(entity)
                    SetEntityVelocity(entity, rebound.x, rebound.y, rebound.z)
                    point, velocity = corrected, rebound
                end
                -- Also accept a real rebound when there was no contact pulse that frame.
                if not collided and (crossedSurface or (after >= 0 and after - before >= 0.75)) then
                    flight.contactSeen = {}
                    processContact(run, id, flight, position, normal, phase, now)
                    flight.surfaceHit = nil
                end
            end
        end
    end
    local hit = flight.surfaceHit
    if hit and now - hit.at <= 80 and flight.collisionAt and now - flight.collisionAt <= 80 then
        processContact(run, id, flight, hit.coords, hit.normal, flight.collisionPhase, now)
        flight.surfaceHit = nil
    end
    if not flight.probe then
        local old = flight.previous
        local predicted = point + velocity * 0.035
        if #(predicted - old) > 0.015 then
            flight.probeOrigin = old
            flight.probeVelocity = (predicted - old) * (1 / 0.035)
            flight.probe = StartShapeTestCapsule(old.x, old.y, old.z, predicted.x, predicted.y, predicted.z,
                0.09, 19, entity, 4)
        end
        flight.previous = point
    end
end

local function loadAssets(run)
    for _, clip in ipairs(run.sequence.clips or { run.clip }) do
        if not run.dictionaries[clip.dict] then
            local loaded = streaming.requestAnimDict(clip.dict, 5000)
            if active ~= run then return false end
            if not loaded then error('Dicionário indisponível: ' .. clip.dict) end
            run.dictionaries[clip.dict] = true
        end
    end
    for _, track in ipairs(run.sequence.tracks) do
        if track.kind == 'prop' and not track.nativeWeapon and not run.externalProps[track.id] then
            local hash = joaat(track.model)
            if not run.models[hash] then
                local ok = streaming.requestModel(hash, 5000)
                if active ~= run then return false end
                if not ok then error('Modelo indisponível: ' .. track.model) end
                run.models[hash] = true
            end
        end
        if active ~= run then return false end
    end

    local requests, pending, accepting = {}, 0, true
    for _, track in ipairs(run.sequence.tracks) do
        if track.kind == 'fx' and track.anchor ~= 'none' and not requests[track.asset] then
            local asset = track.asset
            requests[asset] = true
            pending = pending + 1
            CreateThread(function()
                local ok, loaded = pcall(streaming.requestPtfxAsset, asset, 1800)
                if active ~= run or not accepting then return end
                run.ptfx[asset] = ok and (loaded == true or loaded == 1)
                pending = pending - 1
            end)
        end
    end
    local deadline = GetGameTimer() + 2000
    while pending > 0 and GetGameTimer() < deadline do
        Wait(0)
        if active ~= run then return false end
    end
    accepting = false
    for _, track in ipairs(run.sequence.tracks) do
        if track.kind == 'fx' and track.anchor ~= 'none' and not run.ptfx[track.asset] then
            run.startWarnings[#run.startWarnings + 1] =
                ('Banco de partículas "%s" indisponível para "%s" (%s). A trilha de efeito foi ignorada nesta execução.')
                    :format(track.asset, track.label, track.effect)
        end
    end
    return true
end

function runtime.poseProp(id)
    local prop = pose and pose.props[id]
    return prop and DoesEntityExist(prop.entity) and prop.entity or nil
end

function runtime.clearPose()
    local previous = pose
    pose = nil
    if not previous then return end
    if previous.previousScene then runtime.restoreScene(previous) end
    stopClip(previous)
    for dict in pairs(previous.dictionaries or {}) do RemoveAnimDict(dict) end
    for id in pairs(previous.props) do removeProp(previous, id) end
end

local function withoutDraftEffects(sequence, poseOnly)
    if type(sequence) ~= 'table' or type(sequence.tracks) ~= 'table' then return sequence, {} end
    local tracks, skipped = {}, {}
    local function validName(value)
        return type(value) == 'string' and #value <= 80 and value:match('^[%w_.@_-]+$')
    end
    for _, track in ipairs(sequence.tracks) do
        if type(track) ~= 'table' or track.kind ~= 'fx' then
            tracks[#tracks + 1] = track
        elseif not poseOnly then
            local incomplete = track.anchor ~= 'none' and (not validName(track.asset)
                or not validName(track.effect) or (track.anchor == 'prop' and not validName(track.target)))
            if incomplete then
                skipped[#skipped + 1] = track.label or track.id or 'Partícula'
            else
                tracks[#tracks + 1] = track
            end
        end
    end
    return setmetatable({ tracks = tracks }, { __index = sequence }), skipped
end

local function attachmentsAt(schedule, time, includeBoundary)
    local attached, index = {}, 1
    for _, step in ipairs(schedule) do
        if step.event.time > time or (step.event.time == time and not includeBoundary) then break end
        if step.track.kind == 'prop' and not step.track.nativeWeapon then
            local id, event = step.track.id, step.event
            if not event.ends or (attached[id] and attached[id].event == event.ends) then
                attached[id] = event.action == 'attach' and step or nil
            end
        end
        index = index + 1
    end
    return attached, index
end

function runtime.seekAttachments(sequence, time, ped, layered)
    local propsOnly = withoutDraftEffects(sequence, true)
    local normalized, reason = schema.normalize(propsOnly)
    if not normalized then return false, reason end
    runtime.clearPose()
    local current = { ped = ped, props = {}, effects = {}, preview = true }
    pose = current
    if normalized.scenes and #normalized.scenes > 0 then
        current.sequence = normalized
        runtime.applySceneAt(current, time)
    end
    local attached = attachmentsAt(schema.schedule(normalized, 'time'), time, true)
    for _, step in pairs(attached) do
        local track = step.track
        local hash = joaat(track.model)
        local loaded = streaming.requestModel(hash, 1500)
        if pose ~= current then return false, 'cancelled' end
        if loaded then
            local ok, err = pcall(propAction, current, track, { action = 'attach' })
            SetModelAsNoLongerNeeded(hash)
            if not ok then runtime.clearPose(); return false, tostring(err) end
        else
            runtime.clearPose()
            return false, 'Modelo indisponível: ' .. track.model
        end
    end
    if layered and normalized.clips then
        local plan = schema.clipPlan(normalized.clips)
        current.layerTasks, current.dictionaries = {}, {}
        for _, item in ipairs(plan) do
            local clip = item.clip
            if time >= clip.at and time < item.finish and not current.dictionaries[clip.dict] then
                local loaded = streaming.requestAnimDict(clip.dict, 1500)
                if pose ~= current then return false, 'cancelled' end
                if not loaded then runtime.clearPose(); return false, 'Dicionário indisponível: ' .. clip.dict end
                current.dictionaries[clip.dict] = true
            end
        end
        for _, item in ipairs(plan) do
            local clip = item.clip
            if time >= clip.at and time < item.finish then
                local duration = GetAnimDuration(clip.dict, clip.anim)
                if duration <= 0 then runtime.clearPose(); return false, 'Clipe sem duração: ' .. clip.anim end
                startLayerTask(current, item, duration, time, GetGameTimer(), true)
                current.layerTasks[item].hold = current.layerTasks[item].phase
            end
        end
        CreateThread(function()
            while pose == current and next(current.layerTasks) do
                local ok, reason = pcall(updateLayerTasks, current, time, GetGameTimer())
                if not ok then
                    runtime.clearPose()
                    actionLog(current, 'warn', tostring(reason))
                    return
                end
                Wait(0)
            end
        end)
    end
    return true
end

local function startClip(run, clip, duration, trim, rate)
    run.clip, run.clipRate, run.clipDuration, run.lastPhase = clip, rate, duration, nil
    run.appliedRate = 1.0
    local state = {
        flag = math.floor(tonumber(clip.flag or clip.flags) or 0),
        phase = math.max(0.0, math.min(0.9999, trim / duration)),
        seek = trim > 0.001,
    }
    run.startingClip = true
    run.weaponTrace = nil
    animationDebug(run, ('TaskPlayAnim em sequência: trilha %d, %s/%s, flag %d, início no clipe %.3fs.')
        :format(clip.lane or 1, clip.dict, clip.anim, state.flag, trim))
    if run.editor then
        local ok, reason = run.editor.play(clip, schema.safeSpeed(rate * run.transportRate))
        if active ~= run then return end
        if not ok then error(reason or ('Não foi possível reproduzir: ' .. clip.anim)) end
    else
        local weaponTask
        if run.weaponPlayback then
            local remaining = (duration - trim) / rate
            if clip.length then remaining = math.min(remaining, clip.length - (trim - clip.trim) / rate) end
            weaponTask = math.ceil(math.max(0.05, remaining) * 1000) + 180
        end
        TaskPlayAnim(run.ped, clip.dict, clip.anim, math.abs(clip.blendIn or 8) * 1.0, weaponTask and -2.0 or math.abs(clip.blendOut or 8) * 1.0,
            weaponTask or -1, state.flag, 0.0, false, false, false)
    end
    run.clipActive = true
    local deadline = GetGameTimer() + 1500
    while not playingClip(run.ped, clip) do
        Wait(0)
        if active ~= run then return end
        if GetGameTimer() >= deadline then error('A animação não iniciou: ' .. clip.anim) end
    end
    applySpeed(run)
    if run.preview or run.weaponPlayback or state.seek then
        while not observeClipStart(run, clip, state, GetGameTimer()) do
            Wait(0)
            if active ~= run then return end
            if not playingClip(run.ped, clip) then error('A tarefa foi interrompida durante o início: ' .. clip.anim) end
        end
        run.lastPhase = state.observed
    end
    run.startingClip = nil
    run.motionAt = GetGameTimer()
    if run.weaponPlayback and Config and Config.Debug then
        run.weaponTrace = { started = run.motionAt, nextSample = run.motionAt + 150 }
    end
    return true
end

local function resumePlayback(run)
    run.resuming, run.resumeRequested = true, nil
    if run.clipActive then
        local clip, ped = run.clip, run.ped
        local phase = run.pausedPhase or GetEntityAnimCurrentTime(ped, clip.dict, clip.anim)
        local rate = schema.safeSpeed(run.clipRate * run.transportRate)
        if run.editor and not run.editor.resume(clip, rate) then
            error('O clipe pausado não está mais ativo: ' .. clip.anim)
        end
        applySpeed(run)
        run.lastPhase = phase

        -- The editor releases its pose hold on this same task. Allow the ped to
        -- advance before unfreezing props and consuming any scheduled events.
        local limit = GetGameTimer() + 1000
        repeat
            Wait(0)
            if active ~= run then return false end
            local current = GetEntityAnimCurrentTime(ped, clip.dict, clip.anim)
            if current > phase or (phase > 0.9 and current < 0.1) then break end
            if GetGameTimer() >= limit then
                print(('[pr_animateConfig] Retomada %s/%s: fase pausada=%.6f, fase lida=%.6f, velocidade=%.2f, tarefa ativa=%s')
                    :format(clip.dict, clip.anim, phase, current, run.appliedRate, tostring(IsEntityPlayingAnim(ped, clip.dict, clip.anim, 3))))
                error('O clipe não avançou após continuar: ' .. clip.anim)
            end
        until false
    end

    local now = GetGameTimer()
    local elapsed = now - run.pauseAt
    run.pauseAt = nil
    for _, task in pairs(run.layerTasks or {}) do
        task.observed = task.hold or task.observed
        task.hold = nil
        task.deadline = task.deadline + elapsed
        if task.motionAt then task.motionAt = now end
    end
    run.tickAt, run.motionAt = now, now
    for _, prop in pairs(run.props) do
        if prop.expires then prop.expires = prop.expires + elapsed end
        if prop.flight then prop.flight.began = prop.flight.began + elapsed end
        if prop.pausedVelocity and DoesEntityExist(prop.entity) then
            local v = prop.pausedVelocity
            prop.pausedVelocity = nil
            FreezeEntityPosition(prop.entity, false)
            SetEntityVelocity(prop.entity, v.x, v.y, v.z)
        end
    end
    for _, effect in pairs(run.effects) do
        if effect.expires then effect.expires = effect.expires + elapsed end
    end
    for _, event in ipairs(run.pending) do event.start = event.start + elapsed end
    if run.showDropUntil then run.showDropUntil = run.showDropUntil + elapsed end
    run.resuming, run.pausedPhase = nil, nil
    applySpeed(run)
    SendNUIMessage({ action = 'sequenceResumed' })
    return true
end

local function samplePlayback(run, now)
    local phase = GetEntityAnimCurrentTime(run.ped, run.clip.dict, run.clip.anim)
    local wrapped = run.lastPhase and run.lastPhase - phase > 0.5
    if run.lastPhase ~= phase then
        run.lastPhase, run.motionAt = phase, now
    elseif now - run.motionAt >= 1000 then
        error('O clipe parou de avançar no personagem: ' .. run.clip.anim)
    end
    return (wrapped and 1.0 or phase) * run.clipDuration
end

local function play(run)
    if not loadAssets(run) then return end
    local sequence = run.sequence
    local scene = sequence.clips ~= nil
    local lengths = {}
    local plan, reason, layered
    if scene then
        plan, reason, layered = schema.clipPlan(sequence.clips)
        if not plan then error(reason) end
        if layered then run.layerTasks = {} end
        for index, clip in ipairs(sequence.clips) do
            local duration = GetAnimDuration(clip.dict, clip.anim)
            if duration <= 0 or clip.trim + clip.length * clip.rate > duration + 0.015 then
                error('Recorte fora da duração do clipe ' .. clip.anim)
            end
            lengths[index] = duration
        end
    else
        local clip = run.clip
        local duration = GetAnimDuration(clip.dict, clip.anim)
        local message
        sequence, message = schema.normalize(sequence, duration)
        if not sequence or duration <= 0 then error(message or 'Clipe indisponível.') end
        if not startClip(run, clip, duration, sequence.start, sequence.rate) then return end
    end
    local schedule = schema.schedule(sequence, 'time')
    local ready = false
    local elapsed = scene and run.startAt or 0
    local index, nextClip, clipEnds, lastUpdate = 1, 1, nil, 0
    local waitingForLayer = false
    if elapsed > 0 then
        local attached
        attached, index = attachmentsAt(schedule, elapsed, false)
        for _, step in pairs(attached) do propAction(run, step.track, step.event) end
        for _, track in ipairs(sequence.tracks) do
            if track.kind == 'fx' and not track.propTrigger and track.anchor ~= 'impact' and track.loop then
                local block = fxWindow(track, elapsed)
                if block and block.start < elapsed and (track.anchor ~= 'prop' or run.props[track.target]) then
                    executeAction(run, track, { action = 'start', time = elapsed, useBlock = true })
                end
            end
        end
    end
    run.tickAt = GetGameTimer()
    animationDebug(run, ('Roteiro em %s: %d clipe(s), cursor inicial %.3fs.')
        :format(layered and 'camadas simultâneas' or 'sequência', scene and #sequence.clips or 1, elapsed))

    while active == run do
        if PlayerPedId() ~= run.ped or not DoesEntityExist(run.ped) or IsEntityDead(run.ped) then return runtime.stop('cancelled') end
        if run.resumeRequested and not resumePlayback(run) then return end
        if run.pauseAt and run.clipActive and not run.editor and run.pausedPhase then
            SetEntityAnimCurrentTime(run.ped, run.clip.dict, run.clip.anim, run.pausedPhase)
        end
        if run.pauseAt and layered then
            for item, task in pairs(run.layerTasks) do
                if task.ready then SetEntityAnimCurrentTime(run.ped, item.clip.dict, item.clip.anim, task.hold) end
            end
        end
        if not run.pauseAt then
            local now = GetGameTimer()
            if run.preview and run.clipActive then
                local seconds = samplePlayback(run, now)
                local position = scene and (run.clip.at + (seconds - run.clip.trim) / run.clipRate)
                    or ((seconds - sequence.start) / sequence.rate)
                elapsed = math.max(elapsed, math.min(position, clipEnds or (sequence.finish - sequence.start) / sequence.rate))
            elseif not waitingForLayer then
                elapsed = elapsed + (now - run.tickAt) * run.transportRate / 1000
            end
            run.tickAt = now
            if run.preview and now - lastUpdate >= 45 then
                lastUpdate = now
                local seconds = scene and elapsed or (elapsed * sequence.rate)
                local length = scene and sequence.finish or (sequence.finish - sequence.start)
                SendNUIMessage({ action = 'sequenceProgress', seconds = math.min(seconds, length) })
            end
            local phase = scene and elapsed or sequence.start + elapsed * sequence.rate
            run.phase = phase
            if sequence.scenes and #sequence.scenes > 0 then runtime.applySceneAt(run, phase) end
            local trace = run.weaponTrace
            if trace and run.clipActive and now >= trace.nextSample then
                trace.nextSample = now + 250
                local clip = run.clip
                local hand = GetPedBoneCoords(run.ped, 57005, 0.0, 0.0, 0.0)
                local offset = GetOffsetFromEntityGivenWorldCoords(run.ped, hand.x, hand.y, hand.z)
                animationDebug(run, ('%s %s: %dms, fase %.3f, mão %.3f/%.3f/%.3f, ativa %s.')
                    :format(run.weaponPlayback, clip.anim, now - trace.started,
                        GetEntityAnimCurrentTime(run.ped, clip.dict, clip.anim),
                        offset.x, offset.y, offset.z, tostring(playingClip(run.ped, clip))))
            end
            if not run.timelineDone then
                if layered then
                    waitingForLayer = updateLayerTasks(run, elapsed, now)
                    local item = plan[nextClip]
                    while item and item.clip.at <= elapsed do
                        if elapsed < item.finish then
                            startLayerTask(run, item, lengths[nextClip], elapsed, now, run.startAt > item.clip.at)
                            waitingForLayer = true
                        end
                        nextClip = nextClip + 1
                        item = plan[nextClip]
                    end
                elseif scene then
                    if clipEnds and elapsed >= clipEnds then stopClip(run); clipEnds = nil end
                    local item = plan[nextClip]
                    while item and elapsed >= item.finish do
                        nextClip = nextClip + 1
                        item = plan[nextClip]
                    end
                    if item and elapsed >= item.clip.at then
                        local clip = item.clip
                        clipEnds = item.finish
                        local offset = elapsed - clip.at
                        if offset < 0.025 and run.startAt <= clip.at then offset = 0 end
                        if not startClip(run, clip, lengths[nextClip], clip.trim + offset * clip.rate, clip.rate) then return end
                        now = GetGameTimer()
                        run.tickAt = now
                        nextClip = nextClip + 1
                    end
                end
                if not waitingForLayer then index = advance(run, schedule, index, math.min(phase, sequence.finish)) end
                if not ready and not waitingForLayer then
                    ready = true
                    for id, prop in pairs(run.previewProps or {}) do
                        if not run.props[id] and DoesEntityExist(prop.entity) then SetEntityVisible(prop.entity, false, false) end
                    end
                    for _, prop in ipairs(run.hiddenEditorProps or {}) do
                        if DoesEntityExist(prop.entity) then SetEntityVisible(prop.entity, false, false) end
                    end
                    if run.onReady then run.onReady() end
                    if run.hiddenEditorProps and #run.hiddenEditorProps > 0 then
                        actionLog(run, 'info', ('A prévia ocultou %d cópia(s) do painel com o mesmo modelo e osso das trilhas ativas.')
                            :format(#run.hiddenEditorProps))
                    end
                    for _, warning in ipairs(run.startWarnings) do actionLog(run, 'warn', warning) end
                end
                if phase >= sequence.finish then
                    stopClip(run)
                    run.timelineDone = true
                elseif run.clipActive and not IsEntityPlayingAnim(run.ped, run.clip.dict, run.clip.anim, 3)
                    and elapsed < (clipEnds or (sequence.finish - sequence.start) / sequence.rate) - 0.05 then
                    error('A animação foi interrompida: ' .. run.clip.anim)
                end
            end
            local waiting = false
            for id, prop in pairs(run.props) do
                if prop.flight then checkFlight(run, id, prop, now, phase) end
                if prop.expires and now >= prop.expires then removeProp(run, id)
                elseif prop.flight or prop.expires then waiting = true end
            end
            for i = #run.pending, 1, -1 do
                local event = run.pending[i]
                if event.window and phase >= event.window.finish then
                    table.remove(run.pending, i)
                else
                    event.index = advance(run, event.schedule, event.index, event.startPhase and phase - event.startPhase or (now - event.start) / 1000, event.impact)
                    if not event.schedule[event.index] then table.remove(run.pending, i) end
                end
            end
            for id, effect in pairs(run.effects) do
                if (effect.window and phase >= effect.window.finish) or (effect.expires and now >= effect.expires) then
                    stopEffect(run, id)
                elseif effect.expires then waiting = true end
            end
            -- Impact actions can create a timed prop after the first prop pass.
            for _, prop in pairs(run.props) do if prop.expires then waiting = true end end
            if run.timelineDone and not waiting and #run.pending == 0 and now >= (run.showDropUntil or 0) then
                return runtime.stop('completed')
            end
        end
        Wait(0)
    end
end

local function matchPreviewProps(run, editorProps, requested)
    local bindings, used, firstActions = {}, {}, {}
    local selected, tracks, candidates = {}, {}, {}
    for _, step in ipairs(schema.schedule(run.sequence, 'time')) do
        local id = step.track.id
        firstActions[id] = firstActions[id] or step.event.action
    end
    for _, track in ipairs(run.sequence.tracks) do
        if track.kind == 'prop' and not track.nativeWeapon then tracks[#tracks + 1] = track end
    end
    for _, prop in ipairs(editorProps) do
        if prop.visible ~= false and DoesEntityExist(prop.entity) then
            candidates[#candidates + 1] = prop
        end
    end

    -- Reserve explicit links first. A model can be used on multiple tracks.
    if type(requested) == 'table' then
        for _, track in ipairs(tracks) do
            local id = tonumber(requested[track.id])
            if id then
                for _, prop in ipairs(candidates) do
                    if not used[prop] and prop.id == id and joaat(prop.model) == joaat(track.model) then
                        selected[track.id], used[prop] = prop, true
                        break
                    end
                end
            end
        end
    end

    for _, track in ipairs(tracks) do
        local first = firstActions[track.id] or (track.events[1] and track.events[1].action)
        local match = selected[track.id]
        if not match then
            for _, prop in ipairs(candidates) do
                if not used[prop] and joaat(prop.model) == joaat(track.model) then
                    if sameAttachment(track, prop) then match = prop; break end
                    if first and (not match or (match.boneId ~= track.boneId and prop.boneId == track.boneId)) then
                        match = prop
                    end
                end
            end
        end
        if match then
            used[match] = true
            if first then
                bindings[track.id] = match
                if first ~= 'attach' and first ~= 'spawn' then
                    run.props[track.id] = { entity = match.entity, borrowed = true, attached = true }
                end
            end
        end
    end

    run.hiddenEditorProps = {}
    for _, prop in ipairs(candidates) do
        if not used[prop] and IsEntityAttachedToEntity(prop.entity, run.ped) then
            for _, source in pairs(bindings) do
                if prop.boneId == source.boneId and joaat(prop.model) == joaat(source.model) then
                    run.hiddenEditorProps[#run.hiddenEditorProps + 1] = prop
                    break
                end
            end
        end
    end
    return bindings
end

local function externalProps(sequence, bindings)
    local resolved, used = {}, {}
    if bindings ~= nil and type(bindings) ~= 'table' then return nil, 'Informe os objetos por ID da trilha.' end
    for _, track in ipairs(sequence.tracks) do
        if track.kind == 'prop' and not track.nativeWeapon and not track.exclusive then
            local binding = bindings and bindings[track.id]
            local entity = type(binding) == 'table' and binding.entity or nil
            local netId = type(binding) == 'table' and binding.netId or nil
            if netId ~= nil then
                if entity ~= nil or type(netId) ~= 'number' or netId % 1 ~= 0 or netId <= 0
                    or netId > 65535 or not NetworkDoesEntityExistWithNetworkId(netId) then
                    return nil, 'Network ID inválido ou fora do alcance: ' .. track.id
                end
                entity = NetworkGetEntityFromNetworkId(netId)
            end
            if type(entity) ~= 'number' or entity % 1 ~= 0 or entity <= 0
                or not DoesEntityExist(entity) or GetEntityType(entity) ~= 3 then
                return nil, 'A trilha precisa de um objeto válido: ' .. track.id
            end
            local networked = NetworkGetEntityIsNetworked(entity)
            if networked and (not netId or not NetworkHasControlOfEntity(entity)) then
                return nil, 'Informe o Network ID de um objeto de rede sob seu controle: ' .. track.id
            end
            if used[entity] then return nil, 'Use um objeto diferente em cada trilha externa.' end
            for _, block in ipairs(track.blocks or {}) do
                if block.ending and block.ending ~= 'detach' then
                    return nil, 'Use Desanexar no fim do bloco do objeto externo: ' .. track.id
                end
            end
            for _, event in ipairs(track.events) do
                if event.action ~= 'attach' and event.action ~= 'detach' then
                    return nil, 'A trilha de objeto externo aceita apenas Anexar e Desanexar: ' .. track.id
                end
            end
            resolved[track.id], used[entity] = entity, true
        end
    end
    return resolved
end

function runtime.start(entry, preview, onFinish, onReady, editor, bindings, weaponPlayback, onWeaponVisible)
    if type(entry) ~= 'table' or type(entry.animation) ~= 'table' then return false, 'Selecione uma animação.' end
    local clip = entry.animation
    if type(clip.dict) ~= 'string' or clip.dict == '' or type(clip.anim) ~= 'string' or clip.anim == '' then
        return false, 'Preencha o dicionário e o nome do clipe.'
    end
    local input, skipped = entry.sequence, {}
    if preview then input, skipped = withoutDraftEffects(input, false) end
    local sequence, message = schema.normalize(input)
    if not sequence then return false, message end
    if weaponPlayback then
        for _, track in ipairs(sequence.tracks) do
            if track.kind == 'prop' and track.exclusive == false then track.nativeWeapon = true end
        end
    end
    local objects = {}
    if not preview then
        objects, message = externalProps(sequence, bindings)
        if not objects then return false, message end
    end
    runtime.stop()
    runtime.clearPose()
    local ped = PlayerPedId()
    if ped == 0 or not DoesEntityExist(ped) or IsEntityDead(ped) then return false, 'Personagem indisponível.' end
    local nativeWeapon
    for _, track in ipairs(sequence.tracks) do
        if track.nativeWeapon then
            local hash = GetSelectedPedWeapon(ped)
            if hash ~= joaat('WEAPON_UNARMED') then nativeWeapon = hash end
            break
        end
    end
    if weaponPlayback then
        -- Keep locomotion on the primary task and start without waiting on the weapon pose.
        local function weaponFlag(flag) return (math.floor(tonumber(flag) or 0) & ~(1 | 2 | 4 | 64 | 128 | 1048576)) | 48 | 131072 end
        for _, item in ipairs(sequence.clips or {}) do item.flag = weaponFlag(item.flag) end
        clip = setmetatable({ flag = weaponFlag(clip.flag or clip.flags) }, { __index = clip })
    end
    local speed = preview and tonumber(entry.transportRate)
    if not speed or speed ~= speed or speed < 0.25 or speed > 3.5 then speed = 1 end
    local run = { sequence = sequence, clip = clip, ped = ped, models = {}, props = {}, externalProps = objects, nativeWeapon = nativeWeapon, weaponPlayback = weaponPlayback, onWeaponVisible = onWeaponVisible,
        effects = {}, pending = {}, dictionaries = {}, ptfx = {}, startWarnings = {}, transportRate = speed, preview = preview == true, onFinish = onFinish, onReady = onReady, editor = preview and editor or nil }
    local startAt = preview and tonumber(entry.startAt)
    run.startAt = startAt and startAt == startAt and startAt > 0 and startAt < sequence.finish and startAt or 0
    if run.editor then run.previewProps = matchPreviewProps(run, run.editor.props, entry.editorBindings) end
    active = run
    if nativeWeapon and weaponPlayback ~= 'holster' then SetPedCurrentWeaponVisible(ped, false, false, false, false) end
    CreateThread(function()
        if active ~= run then return end
        for _, label in ipairs(skipped) do
            run.startWarnings[#run.startWarnings + 1] =
                ('"%s" está incompleta ou inválida. Confira o efeito e a âncora para ativá-la.'):format(label)
        end
        local ok, err = pcall(play, run)
        if not ok and active == run then
            local reason = tostring(err):match(':%d+: (.+)$') or tostring(err)
            actionLog(run, 'error', reason)
            runtime.stop(reason)
        end
    end)
    return true
end
