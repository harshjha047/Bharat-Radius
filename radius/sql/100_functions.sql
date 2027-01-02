-- Re-applied on every install (CREATE OR REPLACE). Login logic lives here (TRD §5.2–5.4).

CREATE OR REPLACE FUNCTION radius_encrypt_password(p_plain text, p_key text)
RETURNS bytea LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE AS $$
  SELECT pgp_sym_encrypt(p_plain, p_key, 'cipher-algo=aes256, compress-algo=0, s2k-mode=1');
$$;

-- PPPoE password key: a per-role setting (ALTER ROLE <fr_role> SET app.pw_key, install.sh), never query text,
-- so it cannot appear in `freeradius -X`, pg_stat_statements or a database dump.
CREATE OR REPLACE FUNCTION radius_pw_key()
RETURNS text LANGUAGE plpgsql STABLE AS $$
DECLARE
  k text := nullif(current_setting('app.pw_key', true), '');
BEGIN
  IF k IS NULL THEN
    RAISE EXCEPTION 'app.pw_key is not set for role %', current_user;
  END IF;
  RETURN k;
END $$;

-- Static IP / IPoE subscribers log in by MAC (MikroTik DHCP server sends the client MAC as User-Name; Hotspot
-- login-by=mac does the same). Returns that subscriber's username, or NULL when p_user is not a MAC of one.
-- Only called for MAC-shaped names, so ordinary PPPoE logins pay nothing for it.
CREATE OR REPLACE FUNCTION radius_static_user(p_nas inet, p_user text)
RETURNS text LANGUAGE plpgsql STABLE AS $$
DECLARE
  v_mac text;
  v_user text;
BEGIN
  IF p_user !~* '^([0-9a-f]{2}[:-]){5}[0-9a-f]{2}$' THEN
    RETURN NULL;
  END IF;
  v_mac := upper(replace(p_user, '-', ':'));
  SELECT sub.username INTO v_user
    FROM nas n
    JOIN subscribers sub ON sub.tenant_id = n.tenant_id AND sub.conn_type = 'static' AND sub.mac_lock = v_mac
   WHERE n.nasname = p_nas;
  RETURN v_user;
END $$;

-- Device identity for comparing sessions: a MAC in any usual notation as 12 lower-case hex digits; NULL for anything
-- else (L2TP / PPTP send the caller's IP address), so only a real MAC can ever match.
CREATE OR REPLACE FUNCTION radius_mac(p_id text)
RETURNS text LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT CASE WHEN btrim(p_id) ~* '^(([0-9a-f]{2}[:-]?){5}[0-9a-f]{2}|([0-9a-f]{4}[.]){2}[0-9a-f]{4})$'
              THEN lower(regexp_replace(p_id, '[^0-9A-Fa-f]', '', 'g')) END;
$$;

-- A device may replace its own old session 3 times in any 24 hours. After that the old session counts like any other,
-- so a router that dials the same account twice keeps one connection instead of cutting its own again and again.
CREATE OR REPLACE FUNCTION radius_may_replace(p_tenant integer, p_user text, p_mac text)
RETURNS boolean LANGUAGE plpgsql STABLE AS $$
BEGIN
  RETURN (SELECT count(*) < 3 FROM session_replacements r
           WHERE r.tenant_id = p_tenant AND r.username = p_user AND r.device = radius_mac(p_mac)
             AND r.replaced_at > now() - interval '24 hours');
END $$;

-- p_service / p_proto: Service-Type and Framed-Protocol of the request (MikroTik: Hotspot = Login-User; PPPoE =
-- Framed-User + PPP). Defaults keep the old 3-argument call working while FreeRADIUS reloads its queries.
BEGIN;
SET LOCAL client_min_messages = warning;
DROP FUNCTION IF EXISTS radius_check(inet, text, text, text); -- old form: key as an argument
DROP FUNCTION IF EXISTS radius_check(inet, text, text);       -- before connection types (migration 009)
CREATE OR REPLACE FUNCTION radius_check(p_nas inet, p_user text, p_mac text,
                                        p_service text DEFAULT '', p_proto text DEFAULT '')
RETURNS TABLE (id bigint, username text, attribute text, value text, op text)
LANGUAGE plpgsql STABLE AS $$
#variable_conflict use_column
DECLARE
  s record;
  v_reason text;
  v_mac text := upper(replace(nullif(btrim(p_mac), ''), '-', ':'));
  v_live integer; -- open sessions of the account
  v_own integer;  -- of those, from this same device
  v_static text := radius_static_user(p_nas, p_user);
  -- True while this router's own reseller has a confirm-mode learning window open: its old RADIUS, listed after ours,
  -- decides the logins we would refuse for some reasons (docs/design/password-learning.md).
  v_old boolean := EXISTS (SELECT 1 FROM nas n JOIN learn_windows w ON w.reseller_ext = n.reseller_ext
                            WHERE n.nasname = p_nas AND w.mode = 'confirm' AND w.until > now());
BEGIN
  SELECT sub.id AS sid, sub.username AS uname, sub.status AS sstatus, sub.mac_lock, sub.password_enc, sub.conn_type,
         sub.plan_id, coalesce(sub.sim_use, pl.sim_use, 1) AS sim, t.id AS tid, t.status AS tstatus, t.interim_interval AS interim,
         t.expired_mode = 'reject' AND (sub.plan_id IS NULL OR sub.expires_at <= now()) AS expired,
         sub.pw_state, sub.reseller_ext AS sub_reseller, n.reseller_ext AS nas_reseller, w.mode AS learn_mode,
         sub.static_ip, pl.addr_type, n.public_pool, sub.fixed_nas_ext, n.external_id AS nas_ext,
         (SELECT fn.shortname FROM nas fn WHERE fn.external_id = sub.fixed_nas_ext) AS fixed_nas_name
    INTO s
    FROM nas n
    JOIN tenants t ON t.id = n.tenant_id
    JOIN subscribers sub ON sub.tenant_id = n.tenant_id AND lower(sub.username) = lower(coalesce(v_static, p_user))
    LEFT JOIN plans pl ON pl.id = sub.plan_id
    LEFT JOIN learn_windows w ON w.reseller_ext = sub.reseller_ext AND w.until > now()
   WHERE n.nasname = p_nas;

  IF NOT FOUND THEN
    IF v_old THEN
      id := 0; username := p_user; op := ':=';
      attribute := 'Tmp-String-1'; value := 'old-radius';     RETURN NEXT;
      attribute := 'Tmp-String-0'; value := 'User not found'; RETURN NEXT;
    END IF;
    RETURN;
  END IF;

  v_reason := CASE
    WHEN s.tstatus <> 'active' THEN 'Service provider suspended'
    WHEN s.sstatus = 'suspended' THEN 'Account suspended'
    WHEN s.sstatus = 'disabled' THEN 'Account disabled'
    WHEN s.sstatus = 'terminated' THEN 'Account terminated'
    WHEN s.sstatus = 'new' THEN 'Account not activated'
    WHEN s.conn_type = 'static' AND v_static IS NULL THEN 'Static IP account: login by MAC only'
    -- The MAC is the only credential, so it is honoured only from the DHCP server: never typed into PPPoE or Hotspot.
    WHEN s.conn_type = 'static' AND (p_proto = 'PPP' OR p_service = 'Login-User')
      THEN 'Static IP account: PPPoE / Hotspot login not allowed'
    WHEN s.conn_type = 'pppoe' AND p_service = 'Login-User' THEN 'PPPoE account: Hotspot login not allowed'
    WHEN s.conn_type = 'hotspot' AND p_proto = 'PPP' THEN 'Hotspot account: PPPoE login not allowed'
    WHEN s.conn_type <> 'static' AND s.mac_lock IS NOT NULL AND s.mac_lock IS DISTINCT FROM v_mac
      THEN 'MAC address not allowed'
    WHEN s.expired THEN 'Subscriber account expired'
    -- A public plan never falls back to the router's own (usually private) PPP profile pool.
    WHEN s.addr_type = 'public_dynamic' AND s.conn_type = 'pppoe' AND s.static_ip IS NULL AND s.public_pool IS NULL
      THEN 'No public address pool on this router'
    WHEN s.addr_type = 'public_fixed' AND s.static_ip IS NULL THEN 'No fixed IP assigned'
    -- A fixed public address is routed to one router; through another it would not work.
    WHEN s.fixed_nas_ext IS NOT NULL AND s.fixed_nas_ext IS DISTINCT FROM s.nas_ext
      THEN 'Fixed IP belongs to router ' || coalesce(s.fixed_nas_name, 'another router')
  END;

  -- Simultaneous-use: only sessions heard from within 3 interim periods count, so a crashed router cannot lock users out.
  -- Not for static IP: one MAC is one device, and a DHCP lease renewal re-asks while its session is still open.
  -- Nor this device's own old session (power cut, no Stop): radius_acct replaces it when the new one starts.
  -- Not on a standby: its radacct stops at the primary's failure, so a user re-dialling would match their own old session.
  IF v_reason IS NULL AND s.conn_type <> 'static' AND NOT pg_is_in_recovery() THEN
    SELECT count(*), count(*) FILTER (WHERE radius_mac(a.callingstationid) = radius_mac(p_mac))
      INTO v_live, v_own
      FROM radacct a
     WHERE a.tenant_id = s.tid AND a.username = s.uname AND a.acctstoptime IS NULL
       AND a.acctupdatetime > now() - make_interval(secs => 3 * s.interim);
    IF v_live >= s.sim AND v_own > 0 THEN
      IF radius_may_replace(s.tid, s.uname, p_mac) THEN
        v_live := v_live - v_own;
      END IF;
    END IF;
    IF v_live >= s.sim THEN
      v_reason := 'You are already logged in - access denied';
    END IF;
  END IF;

  id := s.sid; username := s.uname; op := ':=';
  IF v_reason IS NOT NULL THEN
    -- "No Package" customers are imported as not activated, without a plan.
    IF v_old AND (v_reason IN ('Subscriber account expired', 'MAC address not allowed')
                  OR (v_reason = 'Account not activated' AND s.plan_id IS NULL)) THEN
      attribute := 'Tmp-String-1'; value := 'old-radius'; RETURN NEXT;
    ELSE
      attribute := 'Auth-Type';    value := 'Reject';     RETURN NEXT;
    END IF;
    attribute := 'Tmp-String-0'; value := v_reason;  RETURN NEXT;
    RETURN;
  END IF;

  IF v_static IS NOT NULL THEN
    -- The MAC is the credential (the DHCP server sends no usable password).
    attribute := 'Auth-Type'; value := 'Accept'; RETURN NEXT;
    RETURN;
  END IF;
  -- No password yet (docs/design/password-learning.md): never a Cleartext-Password. During the owning reseller's
  -- window, from one of that reseller's own routers (the packet's real source), the site learns it (PAP only);
  -- anything else, including after the window, is refused.
  IF s.pw_state = 'pending' THEN
    IF s.learn_mode IS NOT NULL AND s.nas_reseller IS NOT NULL AND s.nas_reseller = s.sub_reseller THEN
      attribute := 'Tmp-String-1';
      value := CASE s.learn_mode WHEN 'confirm' THEN 'learn-confirm' ELSE 'learn-trust' END;
      RETURN NEXT;
      RETURN;
    END IF;
    attribute := 'Auth-Type';    value := 'Reject';           RETURN NEXT;
    attribute := 'Tmp-String-0'; value := 'Password not set'; RETURN NEXT;
    RETURN;
  END IF;
  attribute := 'Cleartext-Password'; value := pgp_sym_decrypt(s.password_enc, radius_pw_key()); RETURN NEXT;
  IF v_old THEN
    -- Only a wrong password is left to the old RADIUS; the right one is accepted here.
    attribute := 'Tmp-String-1'; value := 'old-radius-if-wrong'; RETURN NEXT;
  END IF;
END $$;
COMMIT;

-- Password learning (docs/design/password-learning.md), called by the FreeRADIUS site for a PAP request that
-- radius_check marked learn-confirm / learn-trust. p_pw_hex = %{hex:User-Password}: no SQL escaping can alter it.
-- confirm: stores an encrypted candidate (the API confirms it against the router within 30 s);
-- trust_first: the first eligible login sets the password (one learn per subscriber and epoch).
-- Returns stored | learned | taken | limited | ineligible | error. Never raises: a raised error would put the
-- statement (with the password) in the server log.
CREATE OR REPLACE FUNCTION radius_learn(p_nas inet, p_user text, p_pw_hex text, p_calling text)
RETURNS text LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = public AS $$
DECLARE
  s record;
  v_pw text;
  v_key text;
BEGIN
  SELECT sub.id, sub.tenant_id, sub.username, sub.external_id, sub.learn_epoch, w.mode
    INTO s
    FROM nas n
    JOIN subscribers sub ON sub.tenant_id = n.tenant_id AND lower(sub.username) = lower(p_user)
    JOIN learn_windows w ON w.reseller_ext = sub.reseller_ext AND w.until > now()
   WHERE n.nasname = p_nas AND n.reseller_ext IS NOT NULL AND n.reseller_ext = sub.reseller_ext
     AND sub.pw_state = 'pending' AND sub.conn_type <> 'static'
     -- Only accounts that may log in at all: new (not activated), suspended, disabled and
     -- terminated never learn.
     AND sub.status IN ('active', 'inactive');
  IF NOT FOUND THEN
    RETURN 'ineligible';
  END IF;
  BEGIN
    v_pw := convert_from(decode(p_pw_hex, 'hex'), 'UTF8');
  EXCEPTION WHEN others THEN
    RETURN 'ineligible';
  END;
  IF v_pw IS NULL OR v_pw !~ '^[\x21-\x7e]{4,64}$' THEN
    RETURN 'ineligible';
  END IF;
  -- Limits count real attempts only (refusals are recorded for metrics but do not extend a block).
  IF (SELECT count(*) FROM password_learn
       WHERE subscriber_id = s.id AND state <> 'limited' AND created_at > now() - interval '60 seconds') >= 3
     OR (SELECT count(*) FROM password_learn
          WHERE subscriber_id = s.id AND state <> 'limited' AND created_at > now() - interval '1 day') >= 20
     OR (SELECT count(*) FROM password_learn
          WHERE nas = p_nas AND state <> 'limited' AND created_at > now() - interval '1 minute') >= 200 THEN
    INSERT INTO password_learn (tenant_id, subscriber_id, external_id, username, nas, mode, epoch, calling, state, reason)
    VALUES (s.tenant_id, s.id, s.external_id, s.username, p_nas, s.mode, s.learn_epoch,
            nullif(upper(p_calling), ''), 'limited', 'limited');
    RETURN 'limited';
  END IF;
  v_key := radius_pw_key();
  IF s.mode = 'trust_first' THEN
    -- One winner per subscriber and epoch: a concurrent attempt waits on the row lock, then finds it learned.
    UPDATE subscribers SET pw_state = 'learned', password_enc = radius_encrypt_password(v_pw, v_key), updated_at = now()
     WHERE id = s.id AND pw_state = 'pending' AND learn_epoch = s.learn_epoch;
    IF NOT FOUND THEN
      RETURN 'taken';
    END IF;
    INSERT INTO password_learn (tenant_id, subscriber_id, external_id, username, nas, mode, epoch, pw_enc, calling,
                                state, decided_at)
    VALUES (s.tenant_id, s.id, s.external_id, s.username, p_nas, s.mode, s.learn_epoch,
            radius_encrypt_password(v_pw, v_key), nullif(upper(p_calling), ''), 'learned', now());
    RETURN 'learned';
  END IF;
  INSERT INTO password_learn (tenant_id, subscriber_id, external_id, username, nas, mode, epoch, pw_enc, pw_digest,
                              calling, state)
  VALUES (s.tenant_id, s.id, s.external_id, s.username, p_nas, s.mode, s.learn_epoch,
          radius_encrypt_password(v_pw, v_key), hmac(v_pw, v_key, 'sha256'), nullif(upper(p_calling), ''),
          'candidate');
  RETURN 'stored';
EXCEPTION WHEN others THEN
  RETURN 'error';
END $$;

CREATE OR REPLACE FUNCTION radius_reply(p_nas inet, p_user text)
RETURNS TABLE (id bigint, username text, attribute text, value text, op text)
LANGUAGE plpgsql STABLE AS $$
#variable_conflict use_column
DECLARE
  r record;
  v_fup boolean;
  -- Static IP / IPoE: Session-Timeout is the DHCP lease; keep it short so the lease renewal re-asks RADIUS and
  -- suspend / expiry / plan changes apply within the hour (MikroTik does not take CoA for DHCP leases).
  v_max_secs integer;
  v_user text := coalesce(radius_static_user(p_nas, p_user), p_user);
BEGIN
  SELECT sub.id AS sid, sub.username AS uname, sub.plan_id, sub.expires_at, sub.static_ip, sub.fup_active, sub.conn_type,
         pl.rate_limit, pl.fup_rate,
         -- Address type: the login router's default pool; no type: the plan's own pool name (as before types).
         CASE pl.addr_type WHEN 'private_dynamic' THEN n.private_pool WHEN 'public_dynamic' THEN n.public_pool
              ELSE pl.ip_pool END AS ip_pool,
         t.expired_rate, t.expired_address_list, t.expired_session_secs, t.interim_interval
    INTO r
    FROM nas n
    JOIN tenants t ON t.id = n.tenant_id AND t.status = 'active'
    JOIN subscribers sub ON sub.tenant_id = n.tenant_id AND sub.status IN ('active', 'inactive')
                        AND lower(sub.username) = lower(v_user)
    LEFT JOIN plans pl ON pl.id = sub.plan_id
   WHERE n.nasname = p_nas;

  IF NOT FOUND THEN
    RETURN;
  END IF;

  id := r.sid; username := r.uname; op := ':=';
  v_max_secs := CASE WHEN r.conn_type = 'static' THEN 3600 ELSE 2592000 END;

  IF r.static_ip IS NOT NULL THEN
    attribute := 'Framed-IP-Address'; value := host(r.static_ip); RETURN NEXT;
  ELSIF r.ip_pool IS NOT NULL AND r.conn_type <> 'hotspot' THEN
    -- Hotspot clients already hold a DHCP address; the Hotspot server profile owns any address pool.
    attribute := 'Framed-Pool'; value := r.ip_pool; RETURN NEXT;
  END IF;
  attribute := 'Acct-Interim-Interval'; value := r.interim_interval::text; RETURN NEXT;

  IF r.plan_id IS NULL OR (r.expires_at IS NOT NULL AND r.expires_at <= now()) THEN
    attribute := 'Mikrotik-Rate-Limit';  value := r.expired_rate;                   RETURN NEXT;
    attribute := 'Mikrotik-Address-List'; value := r.expired_address_list;          RETURN NEXT;
    attribute := 'Session-Timeout';      value := least(r.expired_session_secs, v_max_secs)::text; RETURN NEXT;
    attribute := 'Reply-Message';        value := 'Plan expired';                   RETURN NEXT;
    RETURN;
  END IF;

  v_fup := r.fup_active AND r.fup_rate IS NOT NULL;
  attribute := 'Mikrotik-Rate-Limit';
  value := CASE WHEN v_fup THEN r.fup_rate ELSE r.rate_limit END;
  RETURN NEXT;
  IF v_fup THEN
    attribute := 'Mikrotik-Address-List'; value := 'fup'; RETURN NEXT;
  END IF;
  IF r.expires_at IS NOT NULL OR r.conn_type = 'static' THEN
    attribute := 'Session-Timeout';
    value := greatest(60, least(v_max_secs, coalesce(ceil(extract(epoch FROM r.expires_at - now())), v_max_secs)))::bigint::text;
    RETURN NEXT;
  END IF;

  RETURN QUERY
    SELECT r.sid, r.uname, pa.attribute, pa.value, pa.op
      FROM plan_attributes pa
     WHERE pa.plan_id = r.plan_id
     ORDER BY pa.id;
END $$;

CREATE OR REPLACE FUNCTION radius_online_count(p_nas inet, p_user text)
RETURNS integer LANGUAGE sql STABLE AS $$
  SELECT count(*)::integer
    FROM nas n
    JOIN tenants t ON t.id = n.tenant_id
    JOIN radacct a ON a.tenant_id = n.tenant_id AND a.username = p_user AND a.acctstoptime IS NULL
   WHERE n.nasname = p_nas
     AND a.acctupdatetime > now() - make_interval(secs => 3 * t.interim_interval);
$$;

-- plpgsql, not sql: PostgreSQL 16 re-plans SQL-language functions on every call (+40% login throughput).
CREATE OR REPLACE FUNCTION radius_log_auth(p_nas inet, p_user text, p_reply text, p_reason text, p_calling text)
RETURNS integer LANGUAGE plpgsql AS $$
DECLARE
  v_tenant integer := (SELECT tenant_id FROM nas WHERE nasname = p_nas);
BEGIN
  INSERT INTO radpostauth (tenant_id, username, reply, reason, nasipaddress, callingstationid, authdate)
  VALUES (v_tenant,
          coalesce(radius_static_user(p_nas, p_user),
                   (SELECT sub.username FROM subscribers sub
                     WHERE sub.tenant_id = v_tenant AND lower(sub.username) = lower(p_user)), p_user),
          p_reply,
          -- Reply 0 = no answer was sent: the login was left to the reseller's old RADIUS.
          CASE WHEN p_reply = '0' AND p_reason <> '' THEN p_reason || ' - left to the old RADIUS'
               ELSE nullif(p_reason, '') END,
          p_nas, nullif(upper(p_calling), ''), now());
  RETURN 1;
END $$;

-- True when a newer open session of the same account and device took this one's place (never for static IP). A session
-- not counted as replaced yet (closed as stale or by a restart message) needs the device's limit to allow it.
CREATE OR REPLACE FUNCTION radius_replaced(p_old radacct)
RETURNS boolean LANGUAGE plpgsql STABLE AS $$
BEGIN
  RETURN (p_old.acctterminatecause = 'Session-Replaced'
          OR radius_may_replace(p_old.tenant_id, p_old.username, p_old.callingstationid)) AND EXISTS (
    SELECT 1
      FROM radacct b
      JOIN subscribers s ON s.tenant_id = b.tenant_id AND s.username = b.username AND s.conn_type <> 'static'
     WHERE b.tenant_id = p_old.tenant_id AND b.username = p_old.username AND b.acctstoptime IS NULL
       AND b.radacctid > p_old.radacctid
       AND radius_mac(b.callingstationid) = radius_mac(p_old.callingstationid));
END $$;

-- p_type: start | interim-update | stop | accounting-on | accounting-off. All numeric args arrive as text from FreeRADIUS.
CREATE OR REPLACE FUNCTION radius_acct(
  p_type text, p_nas inet, p_uid text, p_sid text, p_user text,
  p_event_ts text, p_req_ts text, p_delay text, p_sesstime text,
  p_in_oct text, p_in_giga text, p_out_oct text, p_out_giga text,
  p_nasportid text, p_nasporttype text, p_authentic text, p_connectinfo text,
  p_called text, p_calling text, p_servicetype text, p_framedproto text,
  p_framedip text, p_framedipv6 text, p_framedipv6prefix text, p_ifaceid text, p_delegated text,
  p_cause text)
RETURNS integer LANGUAGE plpgsql AS $$
DECLARE
  v_tenant integer;
  v_ts timestamptz;
  v_sess bigint := coalesce(nullif(p_sesstime, '')::bigint, 0);
  v_in bigint := (coalesce(nullif(p_in_giga, '')::bigint, 0) << 32) | coalesce(nullif(p_in_oct, '')::bigint, 0);
  v_out bigint := (coalesce(nullif(p_out_giga, '')::bigint, 0) << 32) | coalesce(nullif(p_out_oct, '')::bigint, 0);
  v_ip inet := nullif(p_framedip, '')::inet;
  v_rows integer;
  v_user text;
  v_conn text;
BEGIN
  SELECT tenant_id INTO v_tenant FROM nas WHERE nasname = p_nas;
  IF v_tenant IS NULL THEN
    RETURN 0;
  END IF;

  v_ts := CASE
    WHEN coalesce(nullif(p_event_ts, '')::bigint, 0) > 0 THEN to_timestamp(p_event_ts::bigint)
    ELSE to_timestamp(p_req_ts::bigint) - make_interval(secs => coalesce(nullif(p_delay, '')::integer, 0))
  END;

  IF p_type IN ('accounting-on', 'accounting-off') THEN
    UPDATE radacct
       SET acctstoptime = v_ts,
           acctterminatecause = 'NAS-Reboot',
           acctsessiontime = greatest(acctsessiontime, extract(epoch FROM v_ts - acctstarttime)::bigint)
     WHERE nasipaddress = p_nas AND acctstoptime IS NULL;
    RETURN 1;
  END IF;

  IF p_type = 'start' THEN
    UPDATE radacct
       SET framedipaddress = coalesce(v_ip, framedipaddress),
           connectinfo_start = coalesce(nullif(p_connectinfo, ''), connectinfo_start)
     WHERE acctuniqueid = p_uid;
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    IF v_rows > 0 THEN
      RETURN 1;
    END IF;
  ELSIF p_type = 'interim-update' THEN
    UPDATE radacct
       SET acctinterval = extract(epoch FROM v_ts - acctupdatetime)::bigint,
           acctupdatetime = v_ts,
           acctsessiontime = v_sess,
           acctinputoctets = v_in,
           acctoutputoctets = v_out,
           framedipaddress = coalesce(v_ip, framedipaddress),
           acctstoptime = NULL,
           acctterminatecause = NULL
     WHERE acctuniqueid = p_uid
       AND (acctstoptime IS NULL
            OR (acctterminatecause IN ('Stale-Session', 'Session-Replaced') AND NOT radius_replaced(radacct))
            -- Closed by Accounting-On/Off while the router kept the session (CHR-020): reopened only when this
            -- Interim proves it is the same, continuous session and nothing newer replaced it.
            OR (acctterminatecause = 'NAS-Reboot'
                AND acctstoptime > now() - interval '1 day'          -- usage_seen still holds its counters
                AND v_ts > acctstoptime                               -- generated after the close, not delayed
                AND v_ts - make_interval(secs => v_sess) < acctstoptime  -- started before the close (not a new
                AND abs(extract(epoch FROM v_ts - make_interval(secs => v_sess) - acctstarttime)) <= 60  -- session
                AND v_sess + 60 >= acctsessiontime                    -- reusing the ID after a real reboot)
                AND v_in >= acctinputoctets AND v_out >= acctoutputoctets  -- counters only grow in a session
                AND NOT radius_replaced(radacct)
                AND NOT EXISTS (                                      -- no newer session took its place
                  SELECT 1 FROM radacct b
                   WHERE b.tenant_id = radacct.tenant_id AND b.nasipaddress = radacct.nasipaddress
                     AND b.username = radacct.username AND b.acctuniqueid <> radacct.acctuniqueid
                     AND b.acctstarttime >= radacct.acctstoptime)));
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    IF v_rows = 0 THEN
      -- Replaced, yet still alive on its router: ask again. Same start time only: after a reboot the router can give
      -- the same session ID to the customer's new session, which must not be cut.
      WITH old AS (
        SELECT a.radacctid, a.tenant_id, a.username, radius_mac(a.callingstationid) AS device,
               a.acctterminatecause <> 'Session-Replaced' AS uncounted
          FROM radacct a
         WHERE a.acctuniqueid = p_uid
           AND a.acctterminatecause IN ('Stale-Session', 'Session-Replaced', 'NAS-Reboot')
           AND abs(extract(epoch FROM v_ts - make_interval(secs => v_sess) - a.acctstarttime)) <= 60
           AND radius_replaced(a)
      ), counted AS (
        INSERT INTO session_replacements (tenant_id, username, device)
        SELECT tenant_id, username, device FROM old WHERE uncounted
      ), marked AS (
        UPDATE radacct a SET acctterminatecause = 'Session-Replaced'
          FROM old WHERE a.acctuniqueid = p_uid AND a.radacctid = old.radacctid AND old.uncounted
      )
      INSERT INTO sessions_to_disconnect SELECT radacctid FROM old ON CONFLICT DO NOTHING;
    END IF;
    IF v_rows > 0 OR EXISTS (SELECT 1 FROM radacct WHERE acctuniqueid = p_uid) THEN
      RETURN 1;
    END IF;
  ELSIF p_type = 'stop' THEN
    UPDATE radacct
       SET acctstoptime = v_ts,
           acctupdatetime = v_ts,
           acctsessiontime = v_sess,
           acctinputoctets = v_in,
           acctoutputoctets = v_out,
           acctterminatecause = nullif(p_cause, ''),
           connectinfo_stop = nullif(p_connectinfo, '')
     WHERE acctuniqueid = p_uid
       AND (acctstoptime IS NULL OR acctterminatecause IN ('Stale-Session', 'NAS-Reboot', 'Session-Replaced'));
    GET DIAGNOSTICS v_rows = ROW_COUNT;
    IF v_rows > 0 OR EXISTS (SELECT 1 FROM radacct WHERE acctuniqueid = p_uid) THEN
      RETURN 1;
    END IF;
  ELSE
    RETURN 1;
  END IF;

  -- No row yet: Start, or Interim/Stop whose Start was lost. Username stored as the subscriber's (case may differ).
  -- Static IP / IPoE (DHCP accounting) reports the MAC: store the subscriber's username so usage and sessions match.
  v_user := radius_static_user(p_nas, p_user);
  IF v_user IS NULL THEN
    SELECT sub.username, sub.conn_type INTO v_user, v_conn FROM subscribers sub WHERE sub.tenant_id = v_tenant AND lower(sub.username) = lower(p_user);
  END IF;
  INSERT INTO radacct (
    tenant_id, acctsessionid, acctuniqueid, username, nasipaddress, nasportid, nasporttype,
    acctstarttime, acctupdatetime, acctstoptime, acctsessiontime, acctauthentic,
    connectinfo_start, connectinfo_stop, acctinputoctets, acctoutputoctets,
    calledstationid, callingstationid, acctterminatecause, servicetype, framedprotocol,
    framedipaddress, framedipv6address, framedipv6prefix, framedinterfaceid, delegatedipv6prefix)
  VALUES (
    v_tenant, p_sid, p_uid, coalesce(v_user, p_user), p_nas, nullif(p_nasportid, ''), nullif(p_nasporttype, ''),
    v_ts - make_interval(secs => v_sess), v_ts,
    CASE WHEN p_type = 'stop' THEN v_ts END,
    v_sess, nullif(p_authentic, ''),
    CASE WHEN p_type = 'start' THEN nullif(p_connectinfo, '') END,
    CASE WHEN p_type = 'stop' THEN nullif(p_connectinfo, '') END,
    v_in, v_out, nullif(p_called, ''), nullif(upper(p_calling), ''),
    CASE WHEN p_type = 'stop' THEN nullif(p_cause, '') END,
    nullif(p_servicetype, ''), nullif(p_framedproto, ''),
    v_ip, nullif(p_framedipv6, '')::inet, nullif(p_framedipv6prefix, '')::inet,
    nullif(p_ifaceid, ''), nullif(p_delegated, '')::inet)
  ON CONFLICT (acctuniqueid, acctstarttime) DO NOTHING;

  -- A device has one session: the new one replaces its old one, which the worker disconnects if it is still alive.
  -- A Start sent now is the newest whatever the router's clock says (it can be wrong after a power cut); a delayed
  -- Start or a first Interim replaces only sessions that began before it.
  IF p_type <> 'stop' AND v_conn <> 'static' THEN
    WITH old AS (
      UPDATE radacct a
         SET acctstoptime = a.acctupdatetime, acctterminatecause = 'Session-Replaced'
       WHERE a.tenant_id = v_tenant AND a.username = v_user AND a.acctstoptime IS NULL AND a.acctuniqueid <> p_uid
         AND radius_mac(a.callingstationid) = radius_mac(p_calling)
         AND (a.acctstarttime <= v_ts - make_interval(secs => v_sess)
              OR (p_type = 'start' AND coalesce(nullif(p_delay, '')::integer, 0) = 0))
         AND radius_may_replace(a.tenant_id, a.username, a.callingstationid)
      RETURNING a.radacctid, a.tenant_id, a.username, radius_mac(a.callingstationid) AS device
    ), counted AS (
      INSERT INTO session_replacements (tenant_id, username, device) SELECT tenant_id, username, device FROM old
    )
    INSERT INTO sessions_to_disconnect SELECT radacctid FROM old ON CONFLICT DO NOTHING;
  END IF;
  RETURN 1;
END $$;

CREATE OR REPLACE FUNCTION radius_close_stale_sessions()
RETURNS integer LANGUAGE plpgsql AS $$
DECLARE
  v_rows integer;
BEGIN
  UPDATE radacct a
     SET acctstoptime = a.acctupdatetime,
         acctterminatecause = 'Stale-Session'
    FROM tenants t
   WHERE t.id = a.tenant_id
     AND a.acctstoptime IS NULL
     AND a.acctupdatetime < now() - interval '3 minutes'
     AND a.acctupdatetime < now() - make_interval(secs => 3 * t.interim_interval);
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  RETURN v_rows;
END $$;

-- Creates month partitions [current .. current+p_months_ahead] for radacct and radpostauth.
-- Keep the horizon short: every login scans all radacct partitions (open sessions are not prunable), and more
-- than 16 relation locks per query leave PostgreSQL's fast-path lock slots. The daily timer keeps one month ahead.
-- Rows that already landed in the default partition for a new range are moved into it.
CREATE OR REPLACE FUNCTION radius_ensure_partitions(p_months_ahead integer DEFAULT 1)
RETURNS integer LANGUAGE plpgsql AS $$
DECLARE
  v_parent text;
  v_col text;
  v_from date;
  v_to date;
  v_name text;
  v_created integer := 0;
  i integer;
BEGIN
  FOR v_parent, v_col IN VALUES ('radacct', 'acctstarttime'), ('radpostauth', 'authdate') LOOP
    FOR i IN 0..p_months_ahead LOOP
      v_from := (date_trunc('month', now() AT TIME ZONE 'UTC') + make_interval(months => i))::date;
      v_to := (v_from + interval '1 month')::date;
      v_name := format('%s_%s', v_parent, to_char(v_from, 'YYYY_MM'));
      CONTINUE WHEN to_regclass(v_name) IS NOT NULL;

      EXECUTE format('CREATE TEMP TABLE _moved (LIKE %I) ON COMMIT DROP', v_parent);
      EXECUTE format(
        'WITH m AS (DELETE FROM %I WHERE %I >= %L::timestamptz AND %I < %L::timestamptz RETURNING *) INSERT INTO _moved SELECT * FROM m',
        v_parent || '_default', v_col, v_from, v_col, v_to);
      EXECUTE format('CREATE TABLE %I PARTITION OF %I FOR VALUES FROM (%L) TO (%L)',
        v_name, v_parent, v_from::timestamptz, v_to::timestamptz);
      EXECUTE format('INSERT INTO %I SELECT * FROM _moved', v_parent);
      DROP TABLE _moved;
      v_created := v_created + 1;
    END LOOP;
  END LOOP;
  RETURN v_created;
END $$;

-- Drops radpostauth month partitions entirely older than p_keep_days (default 90).
CREATE OR REPLACE FUNCTION radius_drop_old_postauth(p_keep_days integer DEFAULT 1100)
RETURNS integer LANGUAGE plpgsql AS $$
DECLARE
  r record;
  v_dropped integer := 0;
BEGIN
  FOR r IN
    SELECT c.relname,
           to_date(right(c.relname, 7), 'YYYY_MM') AS month_start
      FROM pg_inherits i
      JOIN pg_class c ON c.oid = i.inhrelid
      JOIN pg_class p ON p.oid = i.inhparent
     WHERE p.relname = 'radpostauth' AND c.relname ~ '^radpostauth_\d{4}_\d{2}$'
  LOOP
    IF (r.month_start + interval '1 month') < now() - make_interval(days => p_keep_days) THEN
      EXECUTE format('DROP TABLE %I', r.relname);
      v_dropped := v_dropped + 1;
    END IF;
  END LOOP;
  DELETE FROM radpostauth_default WHERE authdate < now() - make_interval(days => p_keep_days);
  RETURN v_dropped;
END $$;

-- Stable hash of what FreeRADIUS needs to know its clients; the NAS watcher restarts FreeRADIUS when it changes. Not
-- the router's name: it is only a label in FreeRADIUS's own log, so a rename restarts nothing.
CREATE OR REPLACE FUNCTION radius_nas_hash()
RETURNS text LANGUAGE sql STABLE AS $$
  SELECT md5(coalesce(string_agg(concat_ws('|', id, host(nasname), type, secret), ',' ORDER BY id), ''))
    FROM nas;
$$;

-- Usage roll-up (WP 2.8), run every 15 min by the workers. Adds what each session transferred since it was last
-- seen to usage_daily for today's IST date (a 15-minute attribution window around midnight is accepted).
-- Sessions are found through the open-session and stop-time indexes; the advisory lock makes concurrent runs wait.
CREATE OR REPLACE FUNCTION radius_usage_rollup(p_window interval DEFAULT interval '30 minutes')
RETURNS TABLE (sessions integer, users integer)
LANGUAGE plpgsql AS $$
DECLARE
  v_since timestamptz := now() - p_window;
  v_day   date := (now() AT TIME ZONE 'Asia/Kolkata')::date;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('radius_usage_rollup'));

  -- One statement: every CTE reads the same snapshot, so usage_seen is compared before it is updated.
  RETURN QUERY
  WITH cur AS (
    SELECT a.radacctid, a.tenant_id, a.username,
           a.acctinputoctets AS i, a.acctoutputoctets AS o, a.acctsessiontime AS s,
           coalesce(u.in_bytes, 0) AS pi, coalesce(u.out_bytes, 0) AS po, coalesce(u.secs, 0) AS ps
      FROM radacct a
      LEFT JOIN usage_seen u ON u.radacctid = a.radacctid
     WHERE (a.acctstoptime IS NULL AND a.acctupdatetime >= v_since)
        OR (a.acctstoptime IS NOT NULL AND a.acctstoptime >= v_since)
  ), delta AS (
    -- counters only grow within a session; a lower value means the row was rewritten: count it from zero
    SELECT radacctid, tenant_id, username, i, o, s,
           CASE WHEN i >= pi THEN i - pi ELSE i END AS di,
           CASE WHEN o >= po THEN o - po ELSE o END AS d_o,
           CASE WHEN s >= ps THEN s - ps ELSE s END AS ds
      FROM cur
  ), seen AS (
    INSERT INTO usage_seen (radacctid, in_bytes, out_bytes, secs, updated_at)
    SELECT radacctid, i, o, s, now() FROM delta
    ON CONFLICT (radacctid) DO UPDATE
      SET in_bytes = EXCLUDED.in_bytes, out_bytes = EXCLUDED.out_bytes, secs = EXCLUDED.secs, updated_at = now()
    RETURNING 1
  ), daily AS (
    INSERT INTO usage_daily (tenant_id, username, day, bytes_in, bytes_out, session_secs)
    SELECT tenant_id, username, v_day, sum(di), sum(d_o), sum(ds)
      FROM delta
     GROUP BY tenant_id, username
    HAVING sum(di) + sum(d_o) + sum(ds) > 0
    ON CONFLICT (tenant_id, username, day) DO UPDATE
      SET bytes_in = usage_daily.bytes_in + EXCLUDED.bytes_in,
          bytes_out = usage_daily.bytes_out + EXCLUDED.bytes_out,
          session_secs = usage_daily.session_secs + EXCLUDED.session_secs
    RETURNING 1
  )
  SELECT (SELECT count(*) FROM seen)::integer, (SELECT count(*) FROM daily)::integer;

  -- Sessions not seen for two days are finished; their last counters are already in usage_daily.
  DELETE FROM usage_seen WHERE updated_at < now() - interval '2 days';
END;
$$;
