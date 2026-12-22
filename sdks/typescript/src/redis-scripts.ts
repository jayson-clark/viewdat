/** The Redis channel backend's Lua scripts, as streaming Appendix A gives them. */

/** The publish script (A.3): the only writer of a channel's `seq` and `log`. */
export const PUBLISH_SCRIPT = `local t = redis.call('TIME')
local now = t[1] * 1000 + math.floor(t[2] / 1000)
if redis.call('EXISTS', KEYS[1]) == 0 then
  redis.call('SET', KEYS[1], string.format('%d', now))
end
local seq = string.format('%d', redis.call('INCR', KEYS[1]))
redis.call('XADD', KEYS[2], '*', 'seq', seq, 'ops', ARGV[1])
local listeners = redis.call('PUBLISH', ARGV[2], seq .. '\\n' .. ARGV[1])
local cutoff = string.format('%d', now - tonumber(ARGV[3]))
if listeners > 0 then
  local len = redis.call('XLEN', KEYS[2])
  local keep = tonumber(ARGV[4])
  if len > keep then
    redis.call('XTRIM', KEYS[2], 'MINID', '~', cutoff, 'LIMIT', len - keep)
  end
  redis.call('PEXPIRE', KEYS[2], 86400000)
else
  redis.call('XTRIM', KEYS[2], 'MINID', '~', cutoff)
  redis.call('PEXPIRE', KEYS[2], ARGV[3])
end
redis.call('PEXPIRE', KEYS[1], 604800000)
return tonumber(seq)`;

/** The read script (A.4): a channel's current `seq` (creating it at the Redis time when missing) and any replay. */
export const READ_SCRIPT = `local t = redis.call('TIME')
local now = t[1] * 1000 + math.floor(t[2] / 1000)
if redis.call('EXISTS', KEYS[1]) == 0 then
  redis.call('SET', KEYS[1], string.format('%d', now))
end
redis.call('PEXPIRE', KEYS[1], 604800000)
local cur = tonumber(redis.call('GET', KEYS[1]))
local out = { cur }
local n = cur - tonumber(ARGV[1])
if tonumber(ARGV[1]) < 0 or n <= 0 or n > tonumber(ARGV[2]) then return out end
local es = redis.call('XREVRANGE', KEYS[2], '+', '-', 'COUNT', n)
if #es ~= n then return out end
for i = 1, n do
  local f, s, o = es[i][2]
  for j = 1, #f, 2 do
    if f[j] == 'seq' then s = f[j + 1] elseif f[j] == 'ops' then o = f[j + 1] end
  end
  if tonumber(s) ~= cur - (i - 1) or o == nil then return { cur } end
  out[2 * (n - i + 1)] = s
  out[2 * (n - i + 1) + 1] = o
end
return out`;

/** The age script (A.4): the ms since a channel's last publish, or -1 when its log is gone. */
export const AGE_SCRIPT = `local t = redis.call('TIME')
local e = redis.call('XREVRANGE', KEYS[1], '+', '-', 'COUNT', 1)
if #e == 0 then return -1 end
return math.max(0, t[1] * 1000 + math.floor(t[2] / 1000) - tonumber(string.match(e[1][1], '^%d+')))`;
