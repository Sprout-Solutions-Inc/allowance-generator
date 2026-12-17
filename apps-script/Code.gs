/**
 * Allowance Generator Toolkit — access + logging backend (hardened)
 *
 * Deploy: Deploy > Manage deployments > edit > New version.
 *   Execute as: Me      Who has access: Anyone   (unchanged)
 *
 * What changed vs the old version:
 *  - Login returns a signed session token. log_* calls need it (no token, no log).
 *  - The email/device written to the logs comes from the token, not from the request.
 *  - Failed PIN / email attempts are rate-limited (lockout), per device, per email and overall.
 *  - device_id is required on every call.
 *  - Email login no longer reveals whether an email exists.
 *  - Raw PINs are no longer written to the Usage Log.
 *  - Everything written to the Sheet is trimmed, length-capped and neutralised against formulas.
 *  - A signing secret is created automatically on first use (Script Properties > SESSION_SECRET).
 *    To log everyone out at once, delete that property.
 */

var CFG = {
  TOKEN_DAYS: 14,          // how long a login stays valid
  MAX_FAILS_DEVICE: 5,     // failed attempts per device before lockout
  MAX_FAILS_TARGET: 8,     // failed attempts per email (or per PIN guess stream) before lockout
  MAX_FAILS_GLOBAL: 40,    // failed attempts across everyone before a short global pause
  LOCK_MIN: 15,            // lockout length, minutes
  MAX_BODY: 30000,         // reject bigger requests
  MIN_NEW_PIN_LEN: 8       // used by generatePins()
};

/* ───────────────────────── entry points ───────────────────────── */

function doPost(e) {
  try {
    if (!e || !e.postData || !e.postData.contents) return respond(fail('Bad request'));
    if (e.postData.contents.length > CFG.MAX_BODY) return respond(fail('Request too large'));
    var data = JSON.parse(e.postData.contents);
    var action = String(data.action || '');
    var deviceId = cleanId(data.device_id);
    if (!deviceId) return respond(fail('Bad request'));

    if (action === 'validate_pin')   return respond(validatePIN(data.pin, data.tool, deviceId));
    if (action === 'validate_email') return respond(validateEmail(data.email, data.tool, deviceId));

    // Everything below needs a valid session token.
    var who = verifyToken(data.token, deviceId);
    if (!who) return respond({success: false, message: 'Session expired. Please log in again.', expired: true});

    if (action === 'log_tool_access') return respond(logToolAccess(who, data.tool));
    if (action === 'log_export')      return respond(logExport(who, data.tool, data.export_type, data.config_snapshot));
    if (action === 'log_session')     return respond(logSession(who, data.duration));
    return respond(fail('Unknown action'));
  } catch (err) {
    return respond(fail('Request failed'));   // no internal error text to the caller
  }
}

function doGet() { return respond(fail('GET not supported')); }

/* ───────────────────────── login ───────────────────────── */

function validatePIN(pin, tool, deviceId) {
  pin = String(pin || '').trim();
  if (!pin || pin.length > 64) return fail('Invalid PIN. Please check and try again.');

  var lock = checkLocked(['dev:' + deviceId, 'pin:all']);
  if (lock) return lock;

  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var users = ss.getSheetByName('Users');
  var data = users.getDataRange().getValues();

  for (var i = 1; i < data.length; i++) {
    var storedPin = String(data[i][2]).trim();
    if (!storedPin || !safeEqual(storedPin, pin)) continue;

    var name = String(data[i][0]).trim();
    var email = String(data[i][1]).trim().toLowerCase();
    var status = String(data[i][3]).trim();
    var access = String(data[i][7] || 'V1,V2').trim();

    if (status === 'USED') return fail('PIN already used. Log in with your email.');
    if (status !== 'UNUSED') return fail('PIN is inactive. Contact your administrator.');

    var now = nowStr();
    users.getRange(i + 1, 4).setValue('USED');
    users.getRange(i + 1, 5).setValue(now);
    users.getRange(i + 1, 6).setValue(safe(tool, 80));
    users.getRange(i + 1, 7).setValue(safe(deviceId, 64));

    // Column D marks "logged in with a PIN" (logSession looks for it). The PIN itself is never stored here.
    ss.getSheetByName('Usage Log').appendRow([now, safe(name, 120), safe(email, 120), 'PIN', 'Hub', '', safe(deviceId, 64)]);
    clearFails(['dev:' + deviceId]);
    return {success: true, message: 'Access granted', name: name, email: email, access: access,
            token: makeToken(email, deviceId), token_days: CFG.TOKEN_DAYS};
  }

  recordFail(['dev:' + deviceId, 'pin:all']);
  return fail('Invalid PIN. Please check and try again.');
}

function validateEmail(email, tool, deviceId) {
  email = String(email || '').trim().toLowerCase();
  var GENERIC = 'Could not verify. Check your email address, or ask your admin for a new PIN.';
  if (!email || email.length > 254 || email.indexOf('@') < 1) return fail(GENERIC);

  var lock = checkLocked(['dev:' + deviceId, 'em:' + email]);
  if (lock) return lock;

  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var data = ss.getSheetByName('Users').getDataRange().getValues();

  for (var i = 1; i < data.length; i++) {
    if (String(data[i][1]).trim().toLowerCase() !== email) continue;
    var status = String(data[i][3]).trim();
    var registered = String(data[i][6] || '').trim();
    // Device must already be registered (set when the PIN was used) and must match.
    if (status === 'USED' && registered && safeEqual(registered, deviceId)) {
      var name = String(data[i][0]).trim();
      var access = String(data[i][7] || 'V1,V2').trim();
      ss.getSheetByName('Usage Log').appendRow([nowStr(), safe(name, 120), safe(email, 120), '', 'Hub', '', safe(deviceId, 64)]);
      clearFails(['dev:' + deviceId, 'em:' + email]);
      return {success: true, message: 'Welcome back', name: name, email: email, access: access,
              token: makeToken(email, deviceId), token_days: CFG.TOKEN_DAYS};
    }
    break;
  }
  recordFail(['dev:' + deviceId, 'em:' + email]);
  return fail(GENERIC);   // same answer whether the email exists or not
}

/* ───────────────────────── logging (token required) ───────────────────────── */

function logToolAccess(who, tool) {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  ss.getSheetByName('Usage Log').appendRow([nowStr(), safe(who.name, 120), safe(who.email, 120), '', safe(tool, 80), '', safe(who.deviceId, 64)]);
  return {success: true, message: 'Tool access logged'};
}

function logExport(who, tool, exportType, configSnapshot) {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  // Export Log columns: Timestamp, Name, Email, Tool, Export Type, Device ID, Config Snapshot
  ss.getSheetByName('Export Log').appendRow([nowStr(), safe(who.name, 120), safe(who.email, 120), safe(tool, 80),
    safe(exportType, 60), safe(who.deviceId, 64), safe(configSnapshot, 8000)]);
  return {success: true, message: 'Export logged'};
}

function logSession(who, duration) {
  duration = String(duration || '');
  if (!/^\d{1,3}:\d{2}:\d{2}$/.test(duration)) return {success: true, message: 'Session logged'};
  var log = SpreadsheetApp.getActiveSpreadsheet().getSheetByName('Usage Log');
  var rows = log.getDataRange().getValues();
  for (var j = rows.length - 1; j >= 1; j--) {            // newest PIN login for this person+device
    if (String(rows[j][2]).trim().toLowerCase() === who.email &&
        String(rows[j][6] || '').trim() === who.deviceId &&
        String(rows[j][3]).trim() !== '') {
      log.getRange(j + 1, 6).setValue(duration);
      break;
    }
  }
  return {success: true, message: 'Session logged'};
}

/* ───────────────────────── session token ───────────────────────── */

function secret_() {
  var props = PropertiesService.getScriptProperties();
  var s = props.getProperty('SESSION_SECRET');
  if (!s) {
    s = Utilities.getUuid() + Utilities.getUuid() + Utilities.getUuid();
    props.setProperty('SESSION_SECRET', s);
  }
  return s;
}

function sign_(payload) {
  var sig = Utilities.computeHmacSha256Signature(payload, secret_());
  return Utilities.base64EncodeWebSafe(sig);
}

function makeToken(email, deviceId) {
  var exp = Date.now() + CFG.TOKEN_DAYS * 86400000;
  var payload = Utilities.base64EncodeWebSafe(JSON.stringify({e: email, d: deviceId, x: exp}));
  return payload + '.' + sign_(payload);
}

/** Returns {email, name, deviceId} if the token is genuine, unexpired, for this device, and the user is still active. */
function verifyToken(token, deviceId) {
  try {
    token = String(token || '');
    var parts = token.split('.');
    if (parts.length !== 2 || token.length > 600) return null;
    if (!safeEqual(sign_(parts[0]), parts[1])) return null;
    var p = JSON.parse(Utilities.newBlob(Utilities.base64DecodeWebSafe(parts[0])).getDataAsString());
    if (!p || p.x < Date.now() || p.d !== deviceId) return null;

    var data = SpreadsheetApp.getActiveSpreadsheet().getSheetByName('Users').getDataRange().getValues();
    for (var i = 1; i < data.length; i++) {
      if (String(data[i][1]).trim().toLowerCase() === p.e) {
        if (String(data[i][3]).trim() !== 'USED') return null;   // admin deactivated the user
        return {email: p.e, name: String(data[i][0]).trim(), deviceId: deviceId};
      }
    }
  } catch (err) {}
  return null;
}

/* ───────────────────────── rate limiting ───────────────────────── */

function failKey_(k) { return 'f_' + Utilities.base64EncodeWebSafe(Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, k)).slice(0, 24); }
function limitFor_(k) { return k.indexOf('dev:') === 0 ? CFG.MAX_FAILS_DEVICE : (k === 'pin:all' ? CFG.MAX_FAILS_GLOBAL : CFG.MAX_FAILS_TARGET); }

function checkLocked(keys) {
  var cache = CacheService.getScriptCache();
  for (var i = 0; i < keys.length; i++) {
    var n = parseInt(cache.get(failKey_(keys[i])) || '0', 10);
    if (n >= limitFor_(keys[i])) {
      return fail('Too many attempts. Please wait ' + CFG.LOCK_MIN + ' minutes and try again.');
    }
  }
  return null;
}

function recordFail(keys) {
  var cache = CacheService.getScriptCache();
  var lock = LockService.getScriptLock();
  try { lock.waitLock(3000); } catch (e) {}
  keys.forEach(function (k) {
    var kk = failKey_(k);
    var n = parseInt(cache.get(kk) || '0', 10) + 1;
    cache.put(kk, String(n), CFG.LOCK_MIN * 60);
  });
  try { lock.releaseLock(); } catch (e) {}
}

function clearFails(keys) {
  var cache = CacheService.getScriptCache();
  keys.forEach(function (k) { cache.remove(failKey_(k)); });
}

/* ───────────────────────── helpers ───────────────────────── */

function fail(msg) { return {success: false, message: msg}; }
function nowStr() { return Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyy-MM-dd HH:mm:ss'); }

function cleanId(v) {
  v = String(v || '').trim();
  return /^[A-Za-z0-9_\-:.]{6,64}$/.test(v) ? v : '';
}

/** Constant-time string compare. */
function safeEqual(a, b) {
  a = String(a); b = String(b);
  var diff = a.length ^ b.length;
  var n = Math.max(a.length, b.length);
  for (var i = 0; i < n; i++) diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return diff === 0;
}

/** Trim, strip control characters, cap length, and stop spreadsheet formulas (= + - @). */
function safe(v, max) {
  var s = String(v === null || v === undefined ? '' : v).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, ' ').trim();
  if (s.length > max) s = s.slice(0, max);
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
  return s;
}

function respond(result) {
  return ContentService.createTextOutput(JSON.stringify(result)).setMimeType(ContentService.MimeType.JSON);
}

/* ───────────────────────── admin helpers (run from the editor, not the web) ───────────────────────── */

/** Run once from the editor to see that the Sheet tabs exist. */
function checkSetup() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  ['Users', 'Usage Log', 'Export Log'].forEach(function (t) {
    Logger.log(t + ': ' + (ss.getSheetByName(t) ? 'OK' : 'MISSING'));
  });
  secret_();
  Logger.log('Signing secret: OK');
}

/** Makes N random PINs (8+ characters, no look-alike letters). Paste them into the Users sheet, column C. */
function generatePins(n) {
  n = n || 10;
  var chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789', out = [];
  for (var i = 0; i < n; i++) {
    var pin = '';
    while (pin.length < CFG.MIN_NEW_PIN_LEN) {
      var b = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, Utilities.getUuid() + Math.random());
      for (var k = 0; k < b.length && pin.length < CFG.MIN_NEW_PIN_LEN; k++) {
        var v = b[k] & 31;               // 0..31 maps cleanly to the 32-char set
        pin += chars.charAt(v);
      }
    }
    out.push(pin);
  }
  Logger.log(out.join('\n'));
  return out;
}
