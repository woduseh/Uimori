export const RISU_NATIVE_LUA_MODEL_FUNCTIONS: readonly string[] = ['LLM', 'axLLM', 'simpleLLM'];

export const RISU_NATIVE_LUA_PRELUDE = String.raw`
local __json, __snapshot, __input, __host = api.json, api.snapshot, api.input, api.host.call
local __history = api.history
local __load, __pcall, __pack, __unpack = load, pcall, table.pack, table.unpack
local __allowed
local function __scoped(allowed, callback, ...)
  local previous = __allowed
  __allowed = allowed and previous ~= false
  local result = __pack(__pcall(callback, ...))
  __allowed = previous
  if not result[1] then error(result[2], 0) end
  return __unpack(result, 2, result.n)
end
local __variables = __input.variables
local __messages, __messagesChanged
local function __chat()
  if __messages == nil then __messages = __snapshot.decode(__history()) end
  return __messages
end
local __callbacks = {editRequest={}, editDisplay={}, editInput={}, editOutput={}}
local __effects = {reloadDisplay=false, stopChat=false, entropyUsed=false, notifications=__json.array({})}
local __id = 'uimori-native-risu'
local function __decode(value)
  if value == __json.null then return nil end
  if type(value) ~= 'table' then return value end
  local result = {}
  for key, item in pairs(value) do result[key] = __decode(item) end
  return result
end
local function __encode(value, seen)
  if value == nil then return __json.null end
  if type(value) ~= 'table' then return value end
  if seen[value] then error('RISU_NATIVE_JSON_CYCLE', 0) end
  seen[value] = true
  local count, maxIndex, dense = 0, 0, true
  for key in pairs(value) do
    count = count + 1
    if type(key) ~= 'number' or key < 1 or key ~= math.floor(key) then
      dense = false
    elseif key > maxIndex then
      maxIndex = key
    end
  end
  local result = (count == 0 or (dense and maxIndex == count)) and __json.array({}) or __json.object({})
  for key, item in pairs(value) do result[key] = __encode(item, seen) end
  seen[value] = nil
  return result
end
json = {
  encode=function(value) return __json.encode(__encode(value, {})) end,
  decode=function(text) return __decode(__json.decode(text)) end
}
function require(name)
  if name == 'json' then return json end
  error('RISU_NATIVE_MODULE_UNSUPPORTED:' .. tostring(name), 0)
end
function async(callback)
  if type(callback) ~= 'function' then error('RISU_NATIVE_CALLBACK_INVALID', 0) end
  return function(...) return callback(...) end
end
local function __key(value)
  if type(value) ~= 'string' or value == '__proto__' or value == 'prototype' or value == 'constructor' then
    error('RISU_NATIVE_VARIABLE_INVALID', 0)
  end
  return value
end
function getChatVar(id, key) return __variables[__key(key)] or 'null' end
function getGlobalVar(id, key) return __input.globalVariables[__key(key)] or 'null' end
function setChatVar(id, key, value)
  local k = __key(key)
  if value == nil then
    __variables[k] = nil
    return
  end
  if type(value) ~= 'string' and type(value) ~= 'number' and type(value) ~= 'boolean' then
    error('RISU_NATIVE_VARIABLE_VALUE', 0)
  end
  __variables[k] = tostring(value)
end
function setChatVarChanged(id, key, value)
  local k = __key(key)
  local nextValue = value == nil and nil or tostring(value)
  if __variables[k] == nextValue then return nil end
  setChatVar(id, k, value)
  return true
end
function getState(id, name) return json.decode(getChatVar(id, '__' .. name)) end
function setState(id, name, value) setChatVar(id, '__' .. name, json.encode(value)) end
function setStateChanged(id, name, value) return setChatVarChanged(id, '__' .. name, json.encode(value)) end
local function __index(index)
  if type(index) ~= 'number' or index ~= index or math.abs(index) == math.huge then error('RISU_NATIVE_CHAT_INDEX', 0) end
  index = index < 0 and math.ceil(index) or math.floor(index)
  if index < 0 then index = #__chat() + index end
  return index + 1
end
local function __copy(value, seen)
  if value == __json.null then return nil end
  if type(value) ~= 'table' then return value end
  seen = seen or {}
  if seen[value] then return seen[value] end
  local result = {}
  seen[value] = result
  for key, item in pairs(value) do result[key] = __copy(item, seen) end
  return result
end
local function __exposeMessage(message)
  if message == nil or message == __json.null then return nil end
  local out = {role=message.role, data=message.data}
  if message.id ~= nil then
    out.id = message.id
    out.chatId = message.id
  end
  if message.time ~= nil then out.time = message.time end
  return out
end
function getChat(id, index) return __exposeMessage(__chat()[__index(index)]) end
function getChatMain(id, index) return __snapshot.encode(__encode(getChat(id, index), {})) end
function getChatData(id, index) local chat = __chat()[__index(index)]; return chat and chat.data or '' end
function getChatRole(id, index) local chat = __chat()[__index(index)]; return chat and chat.role or '' end
function getChatLength(id) return #__chat() end
function getFullChat(id)
  local chat, result = __chat(), {}
  for i = 1, #chat do result[i] = __exposeMessage(chat[i]) end
  return result
end
function getFullChatMain(id) return __snapshot.encode(__encode(getFullChat(id), {})) end
function getRecentChats(id, count)
  local chat, result = __chat(), {}
  for i = math.max(1, #chat - math.max(0, math.floor(count or 0)) + 1), #chat do
    result[#result + 1] = __exposeMessage(chat[i])
  end
  return result
end
function getRecentChatsMain(id, count) return __snapshot.encode(__encode(getRecentChats(id, count), {})) end
local function __writeChat()
  if __input.event == 'display' or __input.event == 'editDisplay' then error('RISU_NATIVE_DISPLAY_CHAT_WRITE_DENIED', 0) end
  __messagesChanged = true
end
function setChat(id, index, value)
  __writeChat()
  local message = __chat()[__index(index)]
  if message then message.data = value or '' end
end
function setChatRole(id, index, role)
  __writeChat()
  local message = __chat()[__index(index)]
  if message then message.role = role == 'user' and 'user' or 'char' end
end
function addChat(id, role, value)
  __writeChat()
  local chat = __chat()
  chat[#chat + 1] = {role=role == 'user' and 'user' or 'char', data=value or ''}
end
function insertChat(id, index, role, value)
  __writeChat()
  local chat = __chat()
  table.insert(chat, math.max(1, math.min(#chat + 1, __index(index))), {role=role == 'user' and 'user' or 'char', data=value or ''})
end
function removeChat(id, index)
  __writeChat()
  local chat, at = __chat(), __index(index)
  if at >= 1 and at <= #chat then table.remove(chat, at) end
end
function cutChat(id, first, last)
  __writeChat()
  local chat, result = __chat(), __json.array({})
  for i = math.max(1, __index(first)), math.min(#chat, __index(last) - 1) do result[#result + 1] = chat[i] end
  __messages = result
end
function setFullChat(id, value)
  __writeChat()
  local priorById = {}
  for _, prev in ipairs(__chat()) do
    if type(prev.id) == 'string' and prev.id ~= '' then priorById[prev.id] = prev end
  end
  local seenIds = {}
  local result = __json.array({})
  for _, message in ipairs(value) do
    if type(message) ~= 'table' or type(message.data) ~= 'string' or (message.role ~= 'char' and message.role ~= 'user') then error('RISU_NATIVE_CHAT_VALUE', 0) end
    local candidateId = type(message.id) == 'string' and message.id or (type(message.chatId) == 'string' and message.chatId or nil)
    local resolvedId, prior = nil, nil
    if candidateId ~= nil and candidateId ~= '' and not seenIds[candidateId] then
      seenIds[candidateId] = true
      resolvedId = candidateId
      prior = priorById[candidateId]
    end
    local entry = {role=message.role, data=message.data}
    if resolvedId ~= nil then entry.id = resolvedId end
    if prior ~= nil and type(prior.time) == 'number' then entry.time = prior.time end
    result[#result + 1] = entry
  end
  __messages = result
end
function setFullChatMain(id, value) setFullChat(id, __decode(__snapshot.decode(value))) end
function getUserLastMessage(id)
  local chat = __chat()
  for i = #chat, 1, -1 do if chat[i].role == 'user' then return chat[i].data end end
  return ''
end
function getCharacterLastMessage(id)
  local chat = __chat()
  for i = #chat, 1, -1 do if chat[i].role == 'char' then return chat[i].data end end
  if __input.activeGreeting ~= nil then return __input.activeGreeting end
  return __input.firstMessage
end
function getName(id) return __input.charName end
function getPersonaName(id) return __input.userName end
function getAuthorsNote(id) return __input.chatAuthorNote end
function getDescription(id) return __input.description end
function getCharacterFirstMessage(id, index)
  if index == nil or index == -1 then return __input.firstMessage end
  if type(index) ~= 'number' or index ~= index or index < 0 then return '' end
  local alt = __input.alternateGreetings
  if type(alt) ~= 'table' then return '' end
  return alt[math.floor(index) + 1] or ''
end
function getBackgroundEmbedding(id) return __input.backgroundHTML end
function reloadDisplay(id) __effects.reloadDisplay = true end
function reloadChat(id) __effects.reloadDisplay = true end
function stopChat(id) __effects.stopChat = true end
local function __notify(kind, message)
  if __input.event == 'display' or __input.event == 'editDisplay' then error('RISU_NATIVE_DISPLAY_INTERACTION_DENIED', 0) end
  if type(message) ~= 'string' then error('RISU_NATIVE_INTERACTION_ARGUMENT', 0) end
  __effects.notifications[#__effects.notifications + 1] = {kind=kind, text=message}
end
function alertNormal(id, message) __notify('normal', message) end
function alertError(id, message) __notify('error', message) end
local function __interact(method, value, defaultValue)
  if __input.event == 'display' or __input.event == 'editDisplay' then error('RISU_NATIVE_DISPLAY_INTERACTION_DENIED', 0) end
  local payload = {value=__encode(value, {})}
  if defaultValue ~= nil then payload.defaultValue = __encode(defaultValue, {}) end
  local result = __decode(__host(method, payload))
  return {await=function() return result end}
end
function alertInput(id, value, defaultValue) return __interact('alertInput', value, defaultValue) end
function alertSelect(id, value) return __interact('alertSelect', value) end
function alertConfirm(id, value) return __interact('alertConfirm', value) end
-- Let Lua 5.4 mix the seed and sample bounded integers. Taking the high bits
-- of one xorshift step from a small seed biased the first roll of every event.
local __rngSeeded = false
local function __initRng(seed)
  if seed == nil then seed = __input.randomSeed end
  api.randomseed(math.tointeger(seed) or math.floor(tonumber(seed) or 1))
  __rngSeeded = true
end
math.randomseed = __initRng
math.random = function(first, last)
  __effects.entropyUsed = true
  if not __rngSeeded then __initRng() end
  if first == nil and last == nil then return api.random() end
  local lo, hi
  if last == nil then lo, hi = 1, math.tointeger(first)
  else lo, hi = math.tointeger(first), math.tointeger(last) end
  -- A signed subtraction can wrap for endpoints on opposite sides of zero.
  if not lo or not hi or hi < lo or hi - lo < 0 or hi - lo > 281474976710656 then
    error('RISU_NATIVE_RANDOM_ARGUMENT', 0)
  end
  return api.random(lo, hi)
end
local function __daysFromCivil(y, m, d)
  y = y - (m <= 2 and 1 or 0)
  local era = math.floor(y / 400)
  local yoe = y - era * 400
  local doy = math.floor((153 * (m + (m > 2 and -3 or 9)) + 2) / 5) + d - 1
  local doe = yoe * 365 + math.floor(yoe / 4) - math.floor(yoe / 100) + doy
  return era * 146097 + doe - 719468
end
local function __civilFromDays(z)
  z = z + 719468
  local era = math.floor(z / 146097)
  local doe = z - era * 146097
  local yoe = math.floor((doe - math.floor(doe / 1460) + math.floor(doe / 36524) - math.floor(doe / 146096)) / 365)
  local y = yoe + era * 400
  local doy = doe - (365 * yoe + math.floor(yoe / 4) - math.floor(yoe / 100))
  local mp = math.floor((5 * doy + 2) / 153)
  local d = doy - math.floor((153 * mp + 2) / 5) + 1
  local m = mp + (mp < 10 and 3 or -9)
  y = y + (m <= 2 and 1 or 0)
  return y, m, d
end
local function __dateParts(epoch)
  local sec = math.floor(tonumber(epoch) or 0)
  local days = math.floor(sec / 86400)
  local rem = sec - days * 86400
  local hour = math.floor(rem / 3600)
  local min = math.floor((rem - hour * 3600) / 60)
  local s = rem - hour * 3600 - min * 60
  local year, month, day = __civilFromDays(days)
  local wday = ((days + 4) % 7) + 1
  local yday = days - __daysFromCivil(year, 1, 1) + 1
  return {year=year, month=month, day=day, hour=hour, min=min, sec=s, wday=wday, yday=yday, isdst=false}
end
os = {
  clock=function() return 0 end,
  difftime=function(t2, t1) return (tonumber(t2) or 0) - (tonumber(t1) or 0) end,
  time=function(tbl)
    if tbl == nil then
      __effects.entropyUsed = true
      return math.floor((__input.now or 0) / 1000)
    end
    if type(tbl) ~= 'table' then error('RISU_NATIVE_TIME_ARGUMENT', 0) end
    local y = math.floor(tonumber(tbl.year) or 1970)
    local m = math.floor(tonumber(tbl.month) or 1)
    local d = math.floor(tonumber(tbl.day) or 1)
    local h = math.floor(tonumber(tbl.hour) or 12)
    local min = math.floor(tonumber(tbl.min) or 0)
    local sec = math.floor(tonumber(tbl.sec) or 0)
    return __daysFromCivil(y, m, d) * 86400 + h * 3600 + min * 60 + sec
  end,
  date=function(fmt, epoch)
    local t
    if epoch ~= nil then
      t = tonumber(epoch)
    else
      __effects.entropyUsed = true
      t = math.floor((__input.now or 0) / 1000)
    end
    local parts = __dateParts(t)
    if fmt == nil then fmt = '%Y-%m-%d %H:%M:%S' end
    if fmt == '*t' or fmt == '!*t' then return parts end
    local clean = fmt:sub(1, 1) == '!' and fmt:sub(2) or fmt
    local pad2 = function(n) return string.format('%02d', n) end
    local map = {
      Y=string.format('%04d', parts.year),
      y=pad2(parts.year % 100),
      m=pad2(parts.month),
      d=pad2(parts.day),
      H=pad2(parts.hour),
      M=pad2(parts.min),
      S=pad2(parts.sec),
      w=tostring(parts.wday - 1),
      j=string.format('%03d', parts.yday),
      F=string.format('%04d-%02d-%02d', parts.year, parts.month, parts.day),
      T=string.format('%02d:%02d:%02d', parts.hour, parts.min, parts.sec),
      x=string.format('%04d-%02d-%02d', parts.year, parts.month, parts.day),
      X=string.format('%02d:%02d:%02d', parts.hour, parts.min, parts.sec),
      c=string.format('%04d-%02d-%02d %02d:%02d:%02d', parts.year, parts.month, parts.day, parts.hour, parts.min, parts.sec),
      ['%']='%',
    }
    return (clean:gsub('%%(.)', function(spec) return map[spec] or ('%' .. spec) end))
  end,
}
function listenEdit(event, callback)
  if not __callbacks[event] or type(callback) ~= 'function' then error('RISU_NATIVE_CALLBACK_INVALID', 0) end
  table.insert(__callbacks[event], callback)
end
local function __awaitable(value)
  if type(value) ~= 'table' then return value end
  return setmetatable(value, {__index={await=function(self) return self end}})
end
local function __promise(value) return {await=function() return value end} end
function hash(id, value) return __promise(__host('hash', {value=__encode(value, {})})) end
function getTokens(id, value)
  if id ~= __id or __input.event == 'display' or __input.event == 'editDisplay' then return __promise(nil) end
  return __promise(__host('getTokens', {value=__encode(value, {})}))
end
local function __model(method, script, allowed, id, prompt, multimodal, options)
  if not allowed or __allowed == false or __input.event == 'display' or __input.event == 'editDisplay' then error('RISU_NATIVE_MODEL_DENIED', 0) end
  local result = __host(method, {__nativeScript=script, prompt=__encode(prompt, {}), useMultimodal=multimodal or false, options=__encode(options or {}, {})})
  return __awaitable(__decode(result))
end
local function __cbs(text)
  local result = __host('cbs', {text=text, variables=__variables, messages=__messagesChanged and __messages or nil})
  __variables = result.variables
  return result.text
end
function cbs(text) return __cbs(text) end
function getPersonaDescription(id) return __cbs(__input.persona) end
function getLoreBooks(id, search)
  -- Wasmoon passes Lua nil as JavaScript null, distinct from a missing comment.
  local result = __host('cbs', {operation='getLoreBooks', search=__encode(search, {}), variables=__variables, messages=__messagesChanged and __messages or nil})
  __variables = result.variables
  return __decode(result.books)
end
function loadLoreBooks(id, reserve)
  local result = __host('cbs', {operation='loadLoreBooks', reserve=reserve or 0, variables=__variables, messages=__messagesChanged and __messages or nil})
  __variables = result.variables
  return __promise(__decode(result.books))
end
function upsertLocalLoreBook(id, name, content, options)
  if __input.event == 'display' or __input.event == 'editDisplay' then error('RISU_NATIVE_DISPLAY_INTERACTION_DENIED', 0) end
  local result = __host('cbs', {operation='upsertLocalLoreBook', name=__encode(name, {}), content=__encode(content, {}), options=__encode(options or {}, {}), variables=__variables, messages=__messagesChanged and __messages or nil})
  __variables = result.variables
  return __promise(result.ok == true)
end
function getCharacterImage(id) return __promise(__input.characterImage or '') end
function getPersonaImage(id) return __promise(__input.personaImage or '') end
function sleep(id, ms) return __promise(nil) end
function log(...) end
function logMain(...) end
local __unsupported = {
 'request', 'generateImage', 'similarity',
 'setName', 'setDescription', 'setCharacterFirstMessage', 'setBackgroundEmbedding'
}
for _, name in ipairs(__unsupported) do
  _G[name] = function(...) error('RISU_NATIVE_API_UNSUPPORTED:' .. name, 0) end
end
-- Authored chunks have separate lexical scopes. The shared public globals preserve Risu local/global
-- lifetime without exposing this bridge's input, host RPC, permission stack or private loader.
local __globals = {}
for key, value in pairs(_G) do
  if key ~= 'api' and key ~= '_G' and key ~= 'load' and key ~= 'listenEdit' then __globals[key] = value end
end
local function __runScript(source, script, allowed)
  local env = {}
  local function wrap(callback)
    return function(...) return __scoped(allowed, callback, ...) end
  end
  env._G = env
  env.LLM = function(id, prompt, multimodal, options) return __model('LLM', script, allowed, id, prompt, multimodal, options) end
  env.axLLM = function(id, prompt, multimodal, options) return __model('axLLM', script, allowed, id, prompt, multimodal, options) end
  env.simpleLLM = function(id, prompt) return __model('simpleLLM', script, allowed, id, prompt, false, {}) end
  env.listenEdit = function(event, callback)
    if not __callbacks[event] or type(callback) ~= 'function' then error('RISU_NATIVE_CALLBACK_INVALID', 0) end
    table.insert(__callbacks[event], wrap(callback))
  end
  env.load = function(source, name, mode, environment)
    if mode ~= nil and mode ~= 't' then return nil, 'LUA_TEXT_ONLY' end
    local callback, err = __load(source, name, 't', environment or env)
    if not callback then return nil, err end
    return wrap(callback)
  end
  setmetatable(env, {
    __metatable='native-risu-script',
    __index=__globals,
    __newindex=function(_, key, value) __globals[key] = type(value) == 'function' and wrap(value) or value end,
    __pairs=function()
      local key
      return function()
        local value
        key, value = next(__globals, key)
        return key, value
      end
    end,
  })
  local callback, err = __load(source, 'native-risu:' .. script, 't', env)
  if not callback then error(err, 0) end
  return __scoped(allowed, callback)
end
`;

export const RISU_NATIVE_LUA_DISPATCH = String.raw`
local function __dispatch()
  local event = __input.event
  local edit = ({display='editDisplay', request='editRequest'})[event] or event
  local value = __input.text
  if edit == 'editRequest' then value = __decode(__input.request) end
  if __callbacks[edit] then
    for _, callback in ipairs(__callbacks[edit]) do
      local nextValue = callback(__id, value, __decode(__input.meta))
      if edit ~= 'editDisplay' or type(nextValue) == 'string' then value = nextValue end
    end
  else
    local name = ({input='onInput', output='onOutput', start='onStart', button='onButtonClick', form='onFormSubmit'})[event]
    if event == 'manual' then name = __input.argument end
    local callback = name and __globals[name]
    if callback ~= nil then
      if type(callback) ~= 'function' then error('RISU_NATIVE_CALLBACK_INVALID', 0) end
      local result
      if event == 'form' then result = callback(__id, __input.argument, __input.metaJson)
      else result = callback(__id, __input.argument) end
      if result == false then __effects.stopChat = true end
    elseif event == 'manual' and not __input.manualHandled then error('RISU_NATIVE_TRIGGER_NOT_FOUND', 0) end
  end
  local result = {ok=true, variables=__variables, messages=__messagesChanged and __messages or nil, effects=__effects}
  if edit == 'editRequest' then result.request=__encode(value, {})
  elseif value ~= __json.null and value ~= nil then result.text=value end
  return result
end
local initialized, initializeError = pcall(__initialize)
while true do
  local ok, result
  if initialized then ok, result = pcall(__dispatch)
  else ok, result = false, initializeError end
  if not ok then result = {ok=false, initialized=initialized, error=type(result) == 'string' and result or 'RISU_NATIVE_LUA_FAILED'} end
  __input = __host('__native.next', result)
  __variables, __messages, __messagesChanged, __rngSeeded = __input.variables, nil, false, false
  __effects = {reloadDisplay=false, stopChat=false, entropyUsed=false, notifications=__json.array({})}
end
`;

const quotedNames = (block: string) => [...block.matchAll(/'([A-Za-z_]\w*)'/gu)].map((m) => m[1]!);

export const RISU_NATIVE_LUA_UNSUPPORTED_FUNCTIONS: string[] = [
  ...quotedNames(/\blocal __unsupported = \{([^}]*)\}/u.exec(RISU_NATIVE_LUA_PRELUDE)?.[1] ?? ''),
  ...[...RISU_NATIVE_LUA_PRELUDE.matchAll(/'RISU_NATIVE_API_UNSUPPORTED:([\w.]+)'/gu)].map(
    (m) => m[1]!
  ),
];
