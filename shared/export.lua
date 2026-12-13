local function encode(value, depth)
    local kind = type(value)
    if kind == "string" then return ("%q"):format(value) end
    if kind == "boolean" then return tostring(value) end
    if kind == "number" and value == value and math.abs(value) < math.huge then return tostring(value) end
    if kind ~= "table" or depth > 20 then error("Valor inválido no roteiro.") end

    local indent = ("    "):rep(depth + 1)
    local keys = {}
    for key in pairs(value) do keys[#keys + 1] = key end
    table.sort(keys, function(a, b)
        if type(a) == type(b) then return a < b end
        return type(a) < type(b)
    end)
    if #keys == 0 then return "{}" end
    local lines = { "{" }
    local list = true
    for index, key in ipairs(keys) do
        if key ~= index then list = false; break end
    end
    for _, key in ipairs(keys) do
        local prefix = list and "" or "[" .. encode(key, depth + 1) .. "] = "
        lines[#lines + 1] = indent .. prefix .. encode(value[key], depth + 1) .. ","
    end
    lines[#lines + 1] = ("    "):rep(depth) .. "}"
    return table.concat(lines, "\n")
end

function AnimateConfigToLua(entry, asFunction)
    if asFunction then
        return "return function()\n    local roteiro = " .. encode(entry, 1)
            .. "\n    return exports.pr_animateConfig:PlayConfig(roteiro)\nend\n"
    end
    return "return " .. encode(entry, 0) .. "\n"
end
