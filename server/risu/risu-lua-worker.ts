import { LuaFactory, LuaLibraries, LuaReturn, LuaType } from 'wasmoon';
import { parentPort, workerData } from 'node:worker_threads';
import type {
  NativeLuaHostReply,
  NativeLuaWorkerInput,
  NativeLuaWorkerLimits,
  NativeLuaWorkerPhase,
  NativeLuaWorkerResultCode,
} from './risu-lua-protocol.js';

// wasmoon 1.16.0 does not expose Emscripten instantiate options, and its shipped memory
// section declares 256 initial / 32768 maximum pages.
function fixedMemoryBinary(source: BufferSource, maximumBytes: number): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(
    source instanceof ArrayBuffer ? source : source.buffer,
    source instanceof ArrayBuffer ? 0 : source.byteOffset,
    source.byteLength
  );
  let cursor = 8;
  const integer = () => {
    let value = 0;
    let shift = 0;
    while (cursor < bytes.length && shift < 35) {
      const byte = bytes[cursor++];
      value += (byte & 127) * 2 ** shift;
      if (!(byte & 128)) return value;
      shift += 7;
    }
    throw new Error('LUA_WASM_MEMORY_CONTRACT');
  };
  while (cursor < bytes.length) {
    const start = cursor;
    const section = bytes[cursor++];
    const size = integer();
    const end = cursor + size;
    if (end > bytes.length) break;
    if (section === 5) {
      const expected = [1, 1, 128, 2, 128, 128, 2];
      if (size !== expected.length || expected.some((value, i) => bytes[cursor + i] !== value))
        break;
      const maximum: number[] = [];
      let pages = Math.ceil(maximumBytes / 65_536);
      do {
        const part = pages % 128;
        pages = Math.floor(pages / 128);
        maximum.push(part + (pages ? 128 : 0));
      } while (pages);
      const section = [1, 1, 128, 2, ...maximum];
      const replacement = new Uint8Array([5, section.length, ...section]);
      const result = new Uint8Array(start + replacement.length + bytes.length - end);
      result.set(bytes.subarray(0, start));
      result.set(replacement, start);
      result.set(bytes.subarray(end), start + replacement.length);
      return result;
    }
    cursor = end;
  }
  throw new Error('LUA_WASM_MEMORY_CONTRACT');
}

async function createEngine(maximumBytes: number) {
  const original = WebAssembly.instantiate;
  let instantiated = false;
  WebAssembly.instantiate = (async (binary: BufferSource, imports?: WebAssembly.Imports) => {
    if (instantiated || binary instanceof WebAssembly.Module)
      throw new Error('LUA_WASM_MEMORY_CONTRACT');
    instantiated = true;
    return original(fixedMemoryBinary(binary, maximumBytes), imports);
  }) as typeof WebAssembly.instantiate;
  try {
    const engine = await new LuaFactory().createEngine({
      openStandardLibs: false,
      enableProxy: false,
      injectObjects: false,
      traceAllocations: true,
    });
    if (!instantiated) throw new Error('LUA_WASM_MEMORY_CONTRACT');
    return engine;
  } finally {
    WebAssembly.instantiate = original;
  }
}

function harnessSource(limits: NativeLuaWorkerLimits) {
  return String.raw`
local source, inputJSON, historyJSON = ...
local type, next, rawget, rawset = type, next, rawget, rawset
local getmetatable, setmetatable = getmetatable, setmetatable
local pcall, error, load = pcall, error, load
local concat, sort = table.concat, table.sort
local byte, sub, format, match = string.byte, string.sub, string.format, string.match
local utfchar, utfcodes = utf8.char, utf8.codes
local floor, huge, yield = math.floor, math.huge, coroutine.yield
local null, kinds = {}, setmetatable({}, {__mode='k'})
local function tagged(kind, value)
  if value == nil then value = {} end
  if type(value) ~= 'table' or value == null or getmetatable(value) ~= nil then error('JSON_VALUE', 0) end
  kinds[value] = kind
  return value
end
local function object(value) return tagged('object', value) end
local function array(value) return tagged('array', value) end
local function encode(value, maximum)
  maximum = maximum or ${limits.guestJsonBytes}
  local chunks, size, nodes, seen = {}, 0, 0, {}
  local function emit(text)
    size = size + #text
    if size > maximum then error('JSON_SIZE', 0) end
    chunks[#chunks + 1] = text
  end
  local function quote(text)
    if #text > maximum - size then error('JSON_SIZE', 0) end
    emit('"')
    local start = 1
    for at, code in utfcodes(text, true) do
      local surrogate = code >= 0xd800 and code <= 0xdfff
      if code == 34 or code == 92 or code < 32 or surrogate then
        if start < at then emit(sub(text, start, at - 1)) end
        if code == 34 then emit('\\"')
        elseif code == 92 then emit('\\\\')
        else emit(format('\\u%04x', code)) end
        start = at + (surrogate and 3 or 1)
      elseif code > 0x10ffff then error('JSON_VALUE', 0) end
    end
    if start <= #text then emit(sub(text, start)) end
    emit('"')
  end
  local visit
  visit = function(item, depth)
    nodes = nodes + 1
    if depth > ${limits.valueDepth} or nodes > ${limits.valueNodes} then error('JSON_VALUE', 0) end
    local kind = type(item)
    if item == null then emit('null')
    elseif kind == 'string' then quote(item)
    elseif kind == 'boolean' then emit(item and 'true' or 'false')
    elseif kind == 'number' then
      if item ~= item or item == huge or item == -huge then error('JSON_VALUE', 0) end
      emit(format('%.17g', item))
    elseif kind == 'table' then
      if seen[item] then error('JSON_VALUE', 0) end
      seen[item] = true
      local count, maximum, numeric = 0, 0, true
      for key in next, item do
        count = count + 1
        if count > ${limits.valueEntries} then error('JSON_VALUE', 0) end
        if type(key) ~= 'number' or key < 1 or key ~= floor(key) then numeric = false
        elseif key > maximum then maximum = key end
      end
      local isarray = kinds[item] == 'array' or (kinds[item] == nil and count > 0 and numeric and maximum == count)
      if isarray then
        if not numeric or maximum ~= count then error('JSON_VALUE', 0) end
        emit('[')
        for i = 1, count do
          if i > 1 then emit(',') end
          visit(rawget(item, i), depth + 1)
        end
        emit(']')
      else
        local entries, usedKeys = {}, {}
        for key in next, item do
          local ktype = type(key)
          local kstr
          if ktype == 'string' then kstr = key
          elseif ktype == 'number' and key == key and key ~= huge and key ~= -huge then kstr = format('%.17g', key)
          else error('JSON_VALUE', 0) end
          if usedKeys[kstr] then error('JSON_VALUE', 0) end
          usedKeys[kstr] = true
          entries[#entries + 1] = {kstr, key}
        end
        sort(entries, function(a, b) return a[1] < b[1] end)
        emit('{')
        for i = 1, #entries do
          if i > 1 then emit(',') end
          quote(entries[i][1]); emit(':'); visit(rawget(item, entries[i][2]), depth + 1)
        end
        emit('}')
      end
      seen[item] = nil
    else error('JSON_VALUE', 0) end
  end
  visit(value, 0)
  return concat(chunks)
end
local function decode(text, maximum)
  if type(text) ~= 'string' or #text > (maximum or ${limits.guestJsonBytes}) then error('JSON_VALUE', 0) end
  local at, nodes = 1, 0
  local function bad() error('JSON_VALUE', 0) end
  local function ws()
    while true do
      local c = byte(text, at)
      if c == 32 or c == 9 or c == 10 or c == 13 then at = at + 1 else return end
    end
  end
  local escapes = {['"']='"', ['\\']='\\', ['/']='/', b='\b', f='\f', n='\n', r='\r', t='\t'}
  local function hex()
    local word = sub(text, at, at + 3)
    if #word ~= 4 or not match(word, '^%x%x%x%x$') then bad() end
    at = at + 4
    return tonumber(word, 16)
  end
  local function str()
    at = at + 1
    local parts, begin = {}, at
    while at <= #text do
      local c = byte(text, at)
      if c == 34 then
        parts[#parts + 1] = sub(text, begin, at - 1)
        at = at + 1
        return concat(parts)
      elseif c == 92 then
        parts[#parts + 1] = sub(text, begin, at - 1)
        at = at + 1
        local esc = sub(text, at, at)
        at = at + 1
        if esc == 'u' then
          local code = hex()
          if code >= 0xd800 and code <= 0xdbff and sub(text, at, at + 1) == '\\u' then
            local saved = at
            at = at + 2
            local low = hex()
            if low >= 0xdc00 and low <= 0xdfff then code = 0x10000 + (code - 0xd800) * 1024 + low - 0xdc00
            else at = saved end
          end
          parts[#parts + 1] = utfchar(code)
        elseif escapes[esc] then parts[#parts + 1] = escapes[esc]
        else bad() end
        begin = at
      elseif c < 32 then bad()
      else at = at + 1 end
    end
    bad()
  end
  local parse
  parse = function(depth)
    ws(); nodes = nodes + 1
    if depth > ${limits.valueDepth} or nodes > ${limits.valueNodes} then bad() end
    local c = sub(text, at, at)
    if c == '"' then return str()
    elseif c == '{' or c == '[' then
      local isarray = c == '['
      local value = isarray and array() or object()
      local ending = isarray and ']' or '}'
      at = at + 1; ws()
      if sub(text, at, at) == ending then at = at + 1; return value end
      local count = 0
      while true do
        count = count + 1
        if count > ${limits.valueEntries} then bad() end
        local key = count
        if not isarray then
          if sub(text, at, at) ~= '"' then bad() end
          key = str(); ws()
          if sub(text, at, at) ~= ':' or rawget(value, key) ~= nil then bad() end
          at = at + 1
        end
        rawset(value, key, parse(depth + 1)); ws()
        c = sub(text, at, at); at = at + 1
        if c == ending then return value end
        if c ~= ',' then bad() end
        ws()
      end
    elseif sub(text, at, at + 3) == 'null' then at = at + 4; return null
    elseif sub(text, at, at + 3) == 'true' then at = at + 4; return true
    elseif sub(text, at, at + 4) == 'false' then at = at + 5; return false
    else
      local begin = at
      if c == '-' then at = at + 1 end
      c = sub(text, at, at)
      if c == '0' then at = at + 1
      elseif match(c, '^[1-9]$') then
        repeat at = at + 1 until not match(sub(text, at, at), '^%d$')
      else bad() end
      if sub(text, at, at) == '.' then
        at = at + 1
        if not match(sub(text, at, at), '^%d$') then bad() end
        repeat at = at + 1 until not match(sub(text, at, at), '^%d$')
      end
      c = sub(text, at, at)
      if c == 'e' or c == 'E' then
        at = at + 1; c = sub(text, at, at)
        if c == '+' or c == '-' then at = at + 1 end
        if not match(sub(text, at, at), '^%d$') then bad() end
        repeat at = at + 1 until not match(sub(text, at, at), '^%d$')
      end
      local value = tonumber(sub(text, begin, at - 1))
      if not value or value == huge or value == -huge then bad() end
      return value
    end
  end
  local value = parse(0); ws()
  if at <= #text then bad() end
  return value
end
local co_create, co_resume, co_status, co_running, co_isyieldable =
  coroutine.create, coroutine.resume, coroutine.status, coroutine.running, coroutine.isyieldable
local guestCo = setmetatable({}, {__mode='k'})
local function guestCreate(fn)
  local c = co_create(fn)
  guestCo[c] = true
  return c
end
local api = decode(inputJSON, ${limits.snapshotJsonBytes})
local calls, resultBytes = 0, 0
api.json = {encode=function(value) return encode(value) end, decode=function(text) return decode(text) end, null=null, object=object, array=array}
api.snapshot = {
  encode=function(value) return encode(value, ${limits.snapshotJsonBytes}) end,
  decode=function(text) return decode(text, ${limits.snapshotJsonBytes}) end,
}
api.history = function() return historyJSON end
api.host = {call=function(method, args)
  if guestCo[co_running()] then error('RISU_LUA_HOST_COROUTINE_DENIED', 0) end
  if type(method) ~= 'string' or #method == 0 or #method > ${limits.hostMethodChars} then error('RISU_LUA_HOST_ARGUMENTS', 0) end
  calls = calls + 1
  if calls > ${limits.hostCalls} then error('RISU_LUA_HOST_CALL_LIMIT', 0) end
  local snapshot = method == '__native.next' or method == 'cbs'
  local maximum = snapshot and ${limits.snapshotJsonBytes} or ${limits.guestJsonBytes}
  local ok, argsJSON = pcall(encode, args, maximum)
  if not ok then error('RISU_LUA_HOST_ARGUMENTS', 0) end
  local success, text, reset, history = yield(method, argsJSON)
  if not success then error(text, 0) end
  if reset then calls, resultBytes, historyJSON = 0, 0, history end
  if not snapshot then resultBytes = resultBytes + #text end
  if #text > maximum or resultBytes > ${limits.hostResultBytes} then error('RISU_LUA_HOST_RESULT_LIMIT', 0) end
  return decode(text, maximum)
end}
local orig_pcall, orig_xpcall, tbl_pack, tbl_unpack = pcall, xpcall, table.pack, table.unpack
local function guestPcall(fn, ...)
  local res = tbl_pack(orig_pcall(fn, ...))
  if not res[1] and res[2] == 'RISU_LUA_PROGRAM_TIMEOUT' then error('RISU_LUA_PROGRAM_TIMEOUT', 0) end
  return tbl_unpack(res, 1, res.n)
end
local function guestXpcall(fn, msgh, ...)
  local res = tbl_pack(orig_xpcall(fn, function(err)
    if err == 'RISU_LUA_PROGRAM_TIMEOUT' then return err end
    if type(msgh) == 'function' then return msgh(err) end
    return err
  end, ...))
  if not res[1] and res[2] == 'RISU_LUA_PROGRAM_TIMEOUT' then error('RISU_LUA_PROGRAM_TIMEOUT', 0) end
  return tbl_unpack(res, 1, res.n)
end
local env = {
  api=api, _VERSION=_VERSION, assert=assert, error=error, ipairs=ipairs, next=next,
  pairs=pairs, pcall=guestPcall, xpcall=guestXpcall, select=select, tonumber=tonumber,
  tostring=tostring, type=type, rawequal=rawequal, rawget=rawget, rawset=rawset,
  rawlen=rawlen, getmetatable=getmetatable, setmetatable=setmetatable,
  coroutine={
    create=guestCreate,
    resume=function(c, ...)
      if not guestCo[c] then error('RISU_NATIVE_COROUTINE_INVALID', 0) end
      local res = tbl_pack(co_resume(c, ...))
      if not res[1] and res[2] == 'RISU_LUA_PROGRAM_TIMEOUT' then error('RISU_LUA_PROGRAM_TIMEOUT', 0) end
      return tbl_unpack(res, 1, res.n)
    end,
    yield=function(...)
      if not guestCo[co_running()] then error('RISU_NATIVE_COROUTINE_ROOT_YIELD', 0) end
      return yield(...)
    end,
    wrap=function(fn)
      local c = guestCreate(fn)
      return function(...)
        local res = table.pack(co_resume(c, ...))
        if not res[1] then error(res[2], 0) end
        return table.unpack(res, 2, res.n)
      end
    end,
    status=function(c)
      if not guestCo[c] then error('RISU_NATIVE_COROUTINE_INVALID', 0) end
      return co_status(c)
    end,
    running=function()
      local cur = co_running()
      if guestCo[cur] then return cur, false end
      return nil, true
    end,
    isyieldable=function(c)
      if c ~= nil then return guestCo[c] == true and co_isyieldable(c) end
      return guestCo[co_running()] == true
    end,
  },
}
local function copy(value)
  local result = {}
  for key, item in next, value do result[key] = item end
  return result
end
local orig_gsub, str_find, tointeger, to_number, to_string, sel =
  string.gsub, string.find, math.tointeger, tonumber, tostring, select
-- Lua 5.4 C str_gsub (lstrlib.c) calls Lua function replacements across a non-yieldable
-- C boundary, so host RPCs (cbs, getLoreBooks, etc.) inside gsub callbacks fail unless
-- function replacements loop in Lua.
local function gsub_step(s, srcl, pos, lastmatch, out, repl, i, j, ...)
  if i == nil then return nil end
  out = out or {}
  if i == pos and j + 1 == lastmatch then
    if pos <= srcl then
      out[#out + 1] = sub(s, pos, pos)
      return pos + 1, lastmatch, false, out
    end
    return nil
  end
  if i > pos then out[#out + 1] = sub(s, pos, i - 1) end
  local val
  if sel('#', ...) == 0 then val = repl(sub(s, i, j))
  else val = repl(...) end
  if val == nil or val == false then
    out[#out + 1] = sub(s, i, j)
  elseif type(val) == 'string' then
    out[#out + 1] = val
  elseif type(val) == 'number' then
    out[#out + 1] = to_string(val)
  else
    error('invalid replacement value (a ' .. type(val) .. ')', 3)
  end
  local next_pos = j + 1
  return next_pos, next_pos, true, out
end
local function yieldable_gsub(s, pattern, repl, n)
  if type(repl) ~= 'function' then
    if n == nil then return orig_gsub(s, pattern, repl) end
    return orig_gsub(s, pattern, repl, n)
  end
  if type(s) == 'number' then s = to_string(s)
  elseif type(s) ~= 'string' then error("bad argument #1 to 'gsub' (string expected, got " .. type(s) .. ")", 2) end
  if type(pattern) == 'number' then pattern = to_string(pattern)
  elseif type(pattern) ~= 'string' then error("bad argument #2 to 'gsub' (string expected, got " .. type(pattern) .. ")", 2) end
  local srcl = #s
  local max_s = srcl + 1
  if n ~= nil then
    max_s = tointeger(n)
    if max_s == nil then
      if to_number(n) == nil then error("bad argument #4 to 'gsub' (number expected, got " .. type(n) .. ")", 2) end
      error("bad argument #4 to 'gsub' (number has no integer representation)", 2)
    end
  end
  if max_s <= 0 then return s, 0 end
  local anchor = byte(pattern, 1) == 94
  local out, count, pos, lastmatch = nil, 0, 1, nil
  while count < max_s do
    local next_pos, next_last, matched, next_out = gsub_step(s, srcl, pos, lastmatch, out, repl, str_find(s, pattern, pos))
    if next_pos == nil then break end
    pos, lastmatch, out = next_pos, next_last, next_out
    if matched then
      count = count + 1
      if anchor then break end
    end
  end
  if count == 0 then return s, 0 end
  if pos <= srcl then out[#out + 1] = sub(s, pos) end
  return concat(out), count
end
-- The string metatable also references this library; replace gsub before copying and remove dump.
string.gsub = yieldable_gsub
env.table, env.string, env.math, env.utf8 = copy(table), copy(string), copy(math), copy(utf8)
string.dump, env.string.dump = nil, nil
-- Only the trusted prelude can use the VM's generator directly. Card scripts
-- see the per-event wrappers that track volatile displays and validate ranges.
api.random, api.randomseed = math.random, math.randomseed
env.math.random, env.math.randomseed = nil, nil
env._G = env
env.load = function(text, name, mode, environment)
  if type(text) ~= 'string' or (mode ~= nil and mode ~= 't') then return nil, 'LUA_TEXT_ONLY' end
  return load(text, name or 'extension', 't', environment or env)
end
local fn = load(source, 'extension', 't', env)
if not fn then return 'E' end
local ok, value = pcall(fn)
if not ok then return 'E' end
if type(value) ~= 'table' or value == null or getmetatable(value) ~= nil or kinds[value] == 'array'
  or rawget(value, 'state') == nil or rawget(value, 'result') == nil then return 'V' end
local count = 0
for key in next, value do
  count = count + 1
  if key ~= 'state' and key ~= 'result' then return 'V' end
end
if count ~= 2 then return 'V' end
local valid, encoded = pcall(encode, value)
if not valid then return encoded == 'JSON_SIZE' and 'L' or 'V' end
return 'O' .. encoded
`;
}

async function run() {
  const input = workerData as NativeLuaWorkerInput;
  const port = parentPort;
  if (!port) return;
  const fail = (code: NativeLuaWorkerResultCode) =>
    port.postMessage({ type: 'result', ok: false, code });
  const limits = input.limits;
  const engine = await createEngine(limits.luaMemoryBytes + 64 * 1024 * 1024);
  const global = engine.global;
  const lua = global.lua;
  let allocatedLimit = 0;
  const invocationBudget = (bytes: number) => {
    const size = Buffer.byteLength(input.source) + bytes;
    allocatedLimit = Math.max(
      allocatedLimit,
      16 * 1024 * 1024 + 6 * (size + limits.guestJsonBytes)
    );
    global.setMemoryMax(Math.min(limits.luaMemoryBytes, allocatedLimit));
    return limits.cpuMs + Math.ceil(size / (1024 * 1024)) * 1_500;
  };
  let cpuRemaining = invocationBudget(
    Buffer.byteLength(input.inputJSON) + Buffer.byteLength(input.historyJSON)
  );
  for (const library of [
    LuaLibraries.Base,
    LuaLibraries.Coroutine,
    LuaLibraries.Table,
    LuaLibraries.String,
    LuaLibraries.Math,
  ])
    global.loadLibrary(library);
  // https://unpkg.com/wasmoon@1.16.0/dist/index.js (2026-11-20): line 475, loadLibrary's
  // LuaLibraries.UTF8 case calls luaopen_string instead of luaopen_utf8.
  lua.luaopen_utf8(global.address);
  lua.lua_setglobal(global.address, 'utf8');
  const thread = global.newThread();
  let deadline = 0;
  let timedOut = false;
  const hook = lua.module.addFunction((state: number) => {
    if (timedOut || performance.now() > deadline) {
      if (!timedOut) {
        timedOut = true;
        lua.lua_sethook(state, hook, 8, 1);
      }
      lua.lua_pushstring(state, 'RISU_LUA_PROGRAM_TIMEOUT');
      lua.lua_error(state);
    }
  }, 'vii');
  lua.lua_sethook(thread.address, hook, 8, 1000);
  thread.loadString(harnessSource(limits), 'uimori-lua-harness');
  thread.pushValue(input.source);
  thread.pushValue(input.inputJSON);
  thread.pushValue(input.historyJSON);
  let args = 3;
  let phaseSequence = 0;
  let hostId = 0;
  let invocationCalls = 0;
  let hostResultBytes = 0;
  const phase = (value: NativeLuaWorkerPhase, hostIds: number[]) =>
    port.postMessage({ type: 'phase', phase: value, sequence: ++phaseSequence, hostIds });
  while (true) {
    phase('active', []);
    const start = performance.now();
    deadline = start + cpuRemaining;
    const status = thread.resume(args);
    cpuRemaining -= performance.now() - start;
    if (timedOut || cpuRemaining <= 0) {
      fail('RISU_LUA_PROGRAM_TIMEOUT');
      return;
    }
    if (status.result !== LuaReturn.Ok && status.result !== LuaReturn.Yield) {
      fail('RISU_LUA_PROGRAM_FAILED');
      return;
    }
    const stringAt = (index: number, max: number) => {
      if (
        lua.lua_type(thread.address, index) !== LuaType.String ||
        lua.lua_rawlen(thread.address, index) > max
      )
        throw new Error('LUA_PROTOCOL');
      return lua.lua_tolstring(thread.address, index, null);
    };
    if (status.result === LuaReturn.Ok) {
      if (status.resultCount !== 1) throw new Error('LUA_PROTOCOL');
      const result = stringAt(-1, limits.guestJsonBytes + 1);
      if (result.startsWith('O'))
        port.postMessage({ type: 'result', ok: true, json: result.slice(1) });
      else
        fail(
          result === 'V'
            ? 'RISU_LUA_PROGRAM_RESULT_VALUE'
            : result === 'L'
              ? 'RISU_LUA_PROGRAM_OUTPUT_SIZE'
              : 'RISU_LUA_PROGRAM_FAILED'
        );
      return;
    }
    if (status.resultCount !== 2 || ++invocationCalls > limits.hostCalls)
      throw new Error('LUA_PROTOCOL');
    const method = stringAt(-2, limits.hostMethodChars);
    const snapshot = method === '__native.next' || method === 'cbs';
    const maximum = snapshot ? limits.snapshotJsonBytes : limits.guestJsonBytes;
    const argsJson = stringAt(-1, maximum);
    thread.pop(2);
    const id = ++hostId;
    const response = new Promise<NativeLuaHostReply>((resolve) => {
      port.once('message', resolve);
    });
    port.postMessage({ type: 'host-call', id, method, argsJson });
    phase('host-wait', [id]);
    const result = await response;
    if (result.ok && result.resetBudget === true) {
      cpuRemaining = invocationBudget(
        Buffer.byteLength(result.json) + Buffer.byteLength(result.historyJSON)
      );
      timedOut = false;
      hostResultBytes = 0;
      invocationCalls = 0;
    }
    if (result.ok) {
      if (!snapshot) hostResultBytes += Buffer.byteLength(result.json);
      if (Buffer.byteLength(result.json) > maximum || hostResultBytes > limits.hostResultBytes) {
        thread.pushValue(false);
        thread.pushValue('RISU_LUA_HOST_RESULT_LIMIT');
      } else {
        thread.pushValue(true);
        thread.pushValue(result.json);
      }
    } else {
      thread.pushValue(false);
      thread.pushValue(
        input.hostErrorCodes.includes(result.code) ? result.code : 'RISU_LUA_HOST_CALL_FAILED'
      );
    }
    const next = result.ok && result.resetBudget === true;
    thread.pushValue(next);
    thread.pushValue(next ? result.historyJSON : '');
    args = 4;
  }
}

void run().catch(() => {
  parentPort?.postMessage({ type: 'result', ok: false, code: 'RISU_LUA_PROGRAM_RUNTIME_FAILED' });
});
