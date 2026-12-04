require('dotenv').config();
const express = require('express');
const path = require('path');
const jwt = require('jsonwebtoken');
const { Pool } = require('pg');

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false },
  max: 5,
});

pool.on('error', (err) => {
  console.error('Lỗi kết nối PostgreSQL pool:', err.message);
});

const SUPABASE_URL = (process.env.SUPABASE_URL || '').replace(/\/$/, '');
const SUPABASE_ANON_KEY = process.env.SUPABASE_ANON_KEY || '';
const JWT_SECRET = process.env.JWT_SECRET || 'doan2_smart_home_gateway_secret';

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

async function supabaseAuthRequest(endpoint, body, bearerToken = null) {
  if (!SUPABASE_URL || !SUPABASE_ANON_KEY) {
    throw new Error('Chưa cấu hình SUPABASE_URL hoặc SUPABASE_ANON_KEY trên server');
  }
  const headers = {
    'Content-Type': 'application/json',
    apikey: SUPABASE_ANON_KEY,
  };
  if (bearerToken) headers.Authorization = `Bearer ${bearerToken}`;

  const res = await fetch(`${SUPABASE_URL}/auth/v1${endpoint}`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.msg || data.error_description || data.error || 'Lỗi xác thực Supabase');
  }
  return data;
}

// ================= KHỞI TẠO & DI TRÚ DATABASE MULTI-GATEWAY =================
async function initDatabase() {
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS users (
        id SERIAL PRIMARY KEY,
        email VARCHAR(150) UNIQUE NOT NULL,
        full_name VARCHAR(100) NOT NULL,
        created_at TIMESTAMPTZ DEFAULT NOW()
      );
    `);

    await pool.query(`
      CREATE TABLE IF NOT EXISTS devices (
        device_id VARCHAR(64) PRIMARY KEY,
        device_name VARCHAR(120) NOT NULL,
        owner_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        gas_threshold INT DEFAULT 600,
        temp_threshold REAL DEFAULT 38.0,
        auto_ventilation BOOLEAN DEFAULT true,
        auto_gas_relay_id INT DEFAULT 1,
        connection_mode VARCHAR(20) DEFAULT 'wifi',
        net_speed_mbps REAL DEFAULT 0,
        rssi INT DEFAULT 0,
        ip_address VARCHAR(50) DEFAULT '0.0.0.0',
        last_seen TIMESTAMPTZ,
        wifi_ssid VARCHAR(100) DEFAULT '',
        wifi_password VARCHAR(100) DEFAULT '',
        wifi_pending_update BOOLEAN DEFAULT false,
        created_at TIMESTAMPTZ DEFAULT NOW()
      );
    `);

    await pool.query(`
      CREATE TABLE IF NOT EXISTS device_members (
        device_id VARCHAR(64) NOT NULL REFERENCES devices(device_id) ON DELETE CASCADE,
        user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        role VARCHAR(20) DEFAULT 'viewer',
        can_relay_1 BOOLEAN DEFAULT false,
        can_relay_2 BOOLEAN DEFAULT false,
        can_relay_3 BOOLEAN DEFAULT false,
        can_relay_4 BOOLEAN DEFAULT false,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        PRIMARY KEY (device_id, user_id)
      );
    `);

    await pool.query(`
      CREATE TABLE IF NOT EXISTS device_relays (
        device_id VARCHAR(64) NOT NULL REFERENCES devices(device_id) ON DELETE CASCADE,
        relay_id INT NOT NULL,
        relay_name VARCHAR(100) NOT NULL,
        state BOOLEAN DEFAULT false,
        is_added BOOLEAN DEFAULT false,
        auto_off_at TIMESTAMPTZ DEFAULT NULL,
        updated_at TIMESTAMPTZ DEFAULT NOW(),
        PRIMARY KEY (device_id, relay_id)
      );
    `);
    await pool.query(`ALTER TABLE device_relays ADD COLUMN IF NOT EXISTS auto_off_at TIMESTAMPTZ DEFAULT NULL;`);

    await pool.query(`
      CREATE TABLE IF NOT EXISTS gateway_sensor_logs (
        id SERIAL PRIMARY KEY,
        device_id VARCHAR(64) NOT NULL,
        temperature REAL DEFAULT 0,
        humidity REAL DEFAULT 0,
        gas_value INT DEFAULT 0,
        created_at TIMESTAMPTZ DEFAULT NOW()
      );
    `);
    await pool.query(`CREATE INDEX IF NOT EXISTS idx_gw_sensor_dev_time ON gateway_sensor_logs(device_id, created_at DESC);`);

    await pool.query(`
      CREATE TABLE IF NOT EXISTS gateway_action_logs (
        id SERIAL PRIMARY KEY,
        device_id VARCHAR(64) NOT NULL,
        actor_email VARCHAR(150) NOT NULL,
        action_desc TEXT NOT NULL,
        created_at TIMESTAMPTZ DEFAULT NOW()
      );
    `);

    await pool.query(`
      CREATE TABLE IF NOT EXISTS gateway_schedules (
        id SERIAL PRIMARY KEY,
        device_id VARCHAR(64) NOT NULL REFERENCES devices(device_id) ON DELETE CASCADE,
        relay_id INT NOT NULL,
        action BOOLEAN DEFAULT true,
        schedule_time VARCHAR(5),
        on_time VARCHAR(5),
        off_time VARCHAR(5),
        enabled BOOLEAN DEFAULT true,
        last_triggered_date VARCHAR(20),
        last_on_date VARCHAR(20),
        last_off_date VARCHAR(20),
        created_at TIMESTAMPTZ DEFAULT NOW()
      );
    `);

    // Di trú dữ liệu lịch cũ sang cấu trúc hỗ trợ cả khung giờ Bật & Tắt
    await pool.query(`ALTER TABLE gateway_schedules ADD COLUMN IF NOT EXISTS on_time VARCHAR(5);`);
    await pool.query(`ALTER TABLE gateway_schedules ADD COLUMN IF NOT EXISTS off_time VARCHAR(5);`);
    await pool.query(`ALTER TABLE gateway_schedules ADD COLUMN IF NOT EXISTS last_on_date VARCHAR(20);`);
    await pool.query(`ALTER TABLE gateway_schedules ADD COLUMN IF NOT EXISTS last_off_date VARCHAR(20);`);
    await pool.query(`ALTER TABLE gateway_schedules ALTER COLUMN action DROP NOT NULL;`);
    await pool.query(`ALTER TABLE gateway_schedules ALTER COLUMN schedule_time DROP NOT NULL;`);
    await pool.query(`
      UPDATE gateway_schedules
      SET on_time = CASE WHEN action = true THEN schedule_time ELSE NULL END,
          off_time = CASE WHEN action = false THEN schedule_time ELSE NULL END
      WHERE on_time IS NULL AND off_time IS NULL AND schedule_time IS NOT NULL;
    `);

    console.log('[INIT] Toàn bộ Database Multi-Gateway + Hẹn giờ Bật/Tắt & Đếm ngược đã sẵn sàng.');
  } catch (err) {
    console.error('Lỗi khởi tạo Database:', err.message);
  }
}
initDatabase();

// ================= BỘ ĐẾM THỜI GIAN THỰC (HẸN GIỜ BẬT/TẮT & ĐẾM NGƯỢC TẮT) =================
setInterval(async () => {
  try {
    // 1. Xử lý các kênh Relay đang chạy chế độ đếm ngược (auto_off_at <= NOW())
    const expiredTimers = await pool.query(
      `UPDATE device_relays
       SET state = false, auto_off_at = NULL, updated_at = NOW()
       WHERE state = true AND auto_off_at IS NOT NULL AND auto_off_at <= NOW()
       RETURNING device_id, relay_id, relay_name`
    );

    for (const item of expiredTimers.rows) {
      await pool.query(
        'INSERT INTO gateway_action_logs (device_id, actor_email, action_desc) VALUES ($1, $2, $3)',
        [item.device_id, 'TIMER', `Hết thời gian đếm ngược -> Tự động TẮT ${item.relay_name} (Kênh ${item.relay_id})`]
      );
    }

    // 2. Xử lý lịch hẹn giờ cố định theo giờ Việt Nam (UTC+7)
    const nowVN = new Date(new Date().toLocaleString('en-US', { timeZone: 'Asia/Ho_Chi_Minh' }));
    const hh = String(nowVN.getHours()).padStart(2, '0');
    const mm = String(nowVN.getMinutes()).padStart(2, '0');
    const currentTime = `${hh}:${mm}`;
    const todayStr = `${nowVN.getFullYear()}-${String(nowVN.getMonth() + 1).padStart(2, '0')}-${String(nowVN.getDate()).padStart(2, '0')}`;

    // Kiểm tra giờ BẬT (on_time)
    const onSchedules = await pool.query(
      `SELECT s.*, r.relay_name FROM gateway_schedules s
       JOIN device_relays r ON s.device_id = r.device_id AND s.relay_id = r.relay_id
       WHERE s.enabled = true AND r.is_added = true AND s.on_time = $1
         AND (s.last_on_date IS NULL OR s.last_on_date != $2)`,
      [currentTime, todayStr]
    );

    for (const sch of onSchedules.rows) {
      await pool.query(
        'UPDATE device_relays SET state = true, auto_off_at = NULL, updated_at = NOW() WHERE device_id = $1 AND relay_id = $2',
        [sch.device_id, sch.relay_id]
      );
      await pool.query('UPDATE gateway_schedules SET last_on_date = $1 WHERE id = $2', [todayStr, sch.id]);
      await pool.query(
        'INSERT INTO gateway_action_logs (device_id, actor_email, action_desc) VALUES ($1, $2, $3)',
        [sch.device_id, 'SCHEDULER', `Lịch hẹn (${currentTime}) -> Tự động BẬT ${sch.relay_name}`]
      );
    }

    // Kiểm tra giờ TẮT (off_time)
    const offSchedules = await pool.query(
      `SELECT s.*, r.relay_name FROM gateway_schedules s
       JOIN device_relays r ON s.device_id = r.device_id AND s.relay_id = r.relay_id
       WHERE s.enabled = true AND r.is_added = true AND s.off_time = $1
         AND (s.last_off_date IS NULL OR s.last_off_date != $2)`,
      [currentTime, todayStr]
    );

    for (const sch of offSchedules.rows) {
      await pool.query(
        'UPDATE device_relays SET state = false, auto_off_at = NULL, updated_at = NOW() WHERE device_id = $1 AND relay_id = $2',
        [sch.device_id, sch.relay_id]
      );
      await pool.query('UPDATE gateway_schedules SET last_off_date = $1 WHERE id = $2', [todayStr, sch.id]);
      await pool.query(
        'INSERT INTO gateway_action_logs (device_id, actor_email, action_desc) VALUES ($1, $2, $3)',
        [sch.device_id, 'SCHEDULER', `Lịch hẹn (${currentTime}) -> Tự động TẮT ${sch.relay_name}`]
      );
    }
  } catch (err) {
    console.error('Lỗi bộ đếm hẹn giờ:', err.message);
  }
}, 5000);

// Middleware xác thực JWT người dùng
function authMiddleware(req, res, next) {
  const authHeader = req.headers.authorization;
  if (!authHeader) return res.status(401).json({ error: 'Chưa đăng nhập' });
  const token = authHeader.split(' ')[1];
  try {
    req.user = jwt.verify(token, JWT_SECRET);
    next();
  } catch {
    res.status(401).json({ error: 'Phiên đăng nhập hết hạn' });
  }
}

// Middleware kiểm tra quyền truy cập vào Gateway cụ thể (:deviceId)
async function gatewayAccessMiddleware(req, res, next) {
  const deviceId = (req.params.deviceId || '').trim();
  if (!deviceId) return res.status(400).json({ error: 'Thiếu mã bộ điều khiển (device_id)' });

  const { rows } = await pool.query(
    `SELECT d.*, m.role, m.can_relay_1, m.can_relay_2, m.can_relay_3, m.can_relay_4
     FROM devices d
     JOIN device_members m ON d.device_id = m.device_id
     WHERE d.device_id = $1 AND m.user_id = $2`,
    [deviceId, req.user.id]
  );

  if (rows.length === 0) {
    return res.status(403).json({ error: 'Bạn không có quyền truy cập bộ điều khiển này' });
  }
  req.gateway = rows[0];
  next();
}

app.get('/healthz', (req, res) => res.send('ok'));

// ================= API ĐĂNG KÝ, ĐĂNG NHẬP & QUÊN MẬT KHẨU =================
app.post('/api/register', async (req, res) => {
  const { email, password, full_name } = req.body;
  if (!email || !password || !full_name) {
    return res.status(400).json({ error: 'Vui lòng nhập đầy đủ Email, Mật khẩu và Họ tên' });
  }
  const cleanEmail = email.trim().toLowerCase();
  try {
    await supabaseAuthRequest('/signup', {
      email: cleanEmail,
      password,
      data: { full_name: full_name.trim() },
    });

    await pool.query(
      `INSERT INTO users (email, full_name)
       VALUES ($1, $2)
       ON CONFLICT (email) DO UPDATE SET full_name = EXCLUDED.full_name`,
      [cleanEmail, full_name.trim()]
    );

    res.status(201).json({
      message: 'Đăng ký tài khoản thành công! Hãy đăng nhập và thêm bộ điều khiển IoT của bạn.',
    });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/login', async (req, res) => {
  const { email, password } = req.body;
  if (!email || !password) return res.status(400).json({ error: 'Vui lòng nhập Email và Mật khẩu' });
  const cleanEmail = email.trim().toLowerCase();

  try {
    const authData = await supabaseAuthRequest('/token?grant_type=password', {
      email: cleanEmail,
      password,
    });

    let { rows } = await pool.query('SELECT * FROM users WHERE email = $1', [cleanEmail]);
    if (rows.length === 0) {
      const displayName = authData.user?.user_metadata?.full_name || cleanEmail.split('@')[0];
      const inserted = await pool.query(
        'INSERT INTO users (email, full_name) VALUES ($1, $2) RETURNING *',
        [cleanEmail, displayName]
      );
      rows = inserted.rows;
    }

    const user = rows[0];
    const payload = { id: user.id, email: user.email, full_name: user.full_name };
    const token = jwt.sign(payload, JWT_SECRET, { expiresIn: '24h' });
    res.json({ token, user: payload });
  } catch (err) {
    res.status(401).json({ error: err.message || 'Email hoặc mật khẩu không chính xác' });
  }
});

app.post('/api/forgot-password', async (req, res) => {
  const { email, redirectTo } = req.body;
  if (!email) return res.status(400).json({ error: 'Vui lòng nhập Email đã đăng ký' });
  try {
    const redirectUrl = redirectTo || `${req.protocol}://${req.get('host')}`;
    await supabaseAuthRequest(`/recover?redirect_to=${encodeURIComponent(redirectUrl)}`, {
      email: email.trim().toLowerCase(),
    });
    res.json({ message: 'Đã gửi liên kết đặt lại mật khẩu qua Email. Vui lòng kiểm tra hộp thư (cả mục Spam).' });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.post('/api/reset-password', async (req, res) => {
  const { access_token, new_password } = req.body;
  if (!access_token || !new_password || new_password.length < 6) {
    return res.status(400).json({ error: 'Mật khẩu mới phải từ 6 ký tự trở lên' });
  }
  try {
    const resSupa = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        apikey: SUPABASE_ANON_KEY,
        Authorization: `Bearer ${access_token}`,
      },
      body: JSON.stringify({ password: new_password }),
    });
    const data = await resSupa.json().catch(() => ({}));
    if (!resSupa.ok) throw new Error(data.msg || data.error_description || 'Link đặt lại mật khẩu đã hết hạn');
    res.json({ message: 'Đổi mật khẩu thành công! Bạn có thể đăng nhập bằng mật khẩu mới.' });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.get('/api/me', authMiddleware, async (req, res) => {
  const { rows } = await pool.query('SELECT id, email, full_name FROM users WHERE id = $1', [req.user.id]);
  if (!rows[0]) return res.status(401).json({ error: 'Không tìm thấy tài khoản' });
  res.json(rows[0]);
});

// ================= API QUẢN LÝ NHIỀU BỘ ĐIỀU KHIỂN (GATEWAYS) =================
app.get('/api/gateways', authMiddleware, async (req, res) => {
  const { rows } = await pool.query(
    `SELECT d.device_id, d.device_name, d.owner_id, d.last_seen, d.ip_address, d.net_speed_mbps, d.rssi,
            m.role, m.can_relay_1, m.can_relay_2, m.can_relay_3, m.can_relay_4
     FROM devices d
     JOIN device_members m ON d.device_id = m.device_id
     WHERE m.user_id = $1
     ORDER BY d.created_at ASC`,
    [req.user.id]
  );
  res.json(rows);
});

app.post('/api/gateways', authMiddleware, async (req, res) => {
  const rawId = (req.body.device_id || '').trim();
  const deviceName = (req.body.device_name || '').trim();
  if (!rawId || !deviceName) {
    return res.status(400).json({ error: 'Vui lòng nhập Mã mạch (Device ID) và Tên gợi nhớ' });
  }

  const deviceId = rawId.toUpperCase();
  const existing = await pool.query('SELECT owner_id FROM devices WHERE device_id = $1', [deviceId]);
  if (existing.rows.length > 0) {
    return res.status(409).json({
      error: 'Mã mạch này đã được liên kết với một tài khoản khác. Hãy yêu cầu chủ mạch chia sẻ quyền cho email của bạn.',
    });
  }

  await pool.query(
    'INSERT INTO devices (device_id, device_name, owner_id) VALUES ($1, $2, $3)',
    [deviceId, deviceName, req.user.id]
  );

  await pool.query(
    `INSERT INTO device_members (device_id, user_id, role, can_relay_1, can_relay_2, can_relay_3, can_relay_4)
     VALUES ($1, $2, 'admin', true, true, true, true)`,
    [deviceId, req.user.id]
  );

  for (let ch = 1; ch <= 4; ch++) {
    await pool.query(
      `INSERT INTO device_relays (device_id, relay_id, relay_name, state, is_added)
       VALUES ($1, $2, $3, false, false)`,
      [deviceId, ch, `Thiết bị Kênh ${ch}`]
    );
  }

  await pool.query(
    'INSERT INTO gateway_action_logs (device_id, actor_email, action_desc) VALUES ($1, $2, $3)',
    [deviceId, req.user.email, `Kích hoạt bộ điều khiển "${deviceName}" (${deviceId})`]
  );

  res.status(201).json({ device_id: deviceId, device_name: deviceName, role: 'admin' });
});

app.put('/api/gateways/:deviceId', authMiddleware, gatewayAccessMiddleware, async (req, res) => {
  if (req.gateway.role !== 'admin') return res.status(403).json({ error: 'Chỉ chủ mạch (Admin) mới được đổi tên' });
  const name = (req.body.device_name || '').trim();
  if (!name) return res.status(400).json({ error: 'Tên không được để trống' });
  await pool.query('UPDATE devices SET device_name = $1 WHERE device_id = $2', [name, req.gateway.device_id]);
  res.json({ device_id: req.gateway.device_id, device_name: name });
});

app.delete('/api/gateways/:deviceId', authMiddleware, gatewayAccessMiddleware, async (req, res) => {
  if (req.gateway.owner_id !== req.user.id) {
    await pool.query('DELETE FROM device_members WHERE device_id = $1 AND user_id = $2', [
      req.gateway.device_id,
      req.user.id,
    ]);
    return res.json({ success: true });
  }
  await pool.query('DELETE FROM devices WHERE device_id = $1', [req.gateway.device_id]);
  res.json({ success: true });
});

// ================= API CHIA SẺ QUYỀN TRÊN TỪNG GATEWAY =================
app.get('/api/gateways/:deviceId/members', authMiddleware, gatewayAccessMiddleware, async (req, res) => {
  if (req.gateway.role !== 'admin') return res.status(403).json({ error: 'Chỉ Admin của mạch mới xem được thành viên' });
  const { rows } = await pool.query(
    `SELECT u.id, u.email, u.full_name, m.role, m.can_relay_1, m.can_relay_2, m.can_relay_3, m.can_relay_4,
            (d.owner_id = u.id) AS is_owner
     FROM device_members m
     JOIN users u ON m.user_id = u.id
     JOIN devices d ON m.device_id = d.device_id
     WHERE m.device_id = $1
     ORDER BY is_owner DESC, u.id ASC`,
    [req.gateway.device_id]
  );
  res.json(rows);
});

app.post('/api/gateways/:deviceId/members/share', authMiddleware, gatewayAccessMiddleware, async (req, res) => {
  if (req.gateway.role !== 'admin') return res.status(403).json({ error: 'Chỉ Admin của mạch mới được chia sẻ quyền' });
  const { email, role, can_relay_1, can_relay_2, can_relay_3, can_relay_4 } = req.body;
  if (!email) return res.status(400).json({ error: 'Vui lòng nhập Email tài khoản cần chia sẻ' });

  const cleanEmail = email.trim().toLowerCase();
  const targetUser = await pool.query('SELECT id FROM users WHERE email = $1', [cleanEmail]);
  if (targetUser.rows.length === 0) {
    return res.status(404).json({ error: 'Email này chưa đăng ký tài khoản trên ứng dụng.' });
  }

  const targetUserId = targetUser.rows[0].id;
  if (targetUserId === req.gateway.owner_id) {
    return res.status(400).json({ error: 'Không thể thay đổi quyền của chủ sở hữu gốc.' });
  }

  const isAdminRole = role === 'admin';
  await pool.query(
    `INSERT INTO device_members (device_id, user_id, role, can_relay_1, can_relay_2, can_relay_3, can_relay_4)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (device_id, user_id) DO UPDATE
     SET role = EXCLUDED.role,
         can_relay_1 = EXCLUDED.can_relay_1,
         can_relay_2 = EXCLUDED.can_relay_2,
         can_relay_3 = EXCLUDED.can_relay_3,
         can_relay_4 = EXCLUDED.can_relay_4`,
    [
      req.gateway.device_id,
      targetUserId,
      role,
      isAdminRole ? true : !!can_relay_1,
      isAdminRole ? true : !!can_relay_2,
      isAdminRole ? true : !!can_relay_3,
      isAdminRole ? true : !!can_relay_4,
    ]
  );

  await pool.query(
    'INSERT INTO gateway_action_logs (device_id, actor_email, action_desc) VALUES ($1, $2, $3)',
    [req.gateway.device_id, req.user.email, `Chia sẻ quyền (${role}) cho "${cleanEmail}"`]
  );
  res.json({ success: true });
});

app.delete('/api/gateways/:deviceId/members/:userId', authMiddleware, gatewayAccessMiddleware, async (req, res) => {
  if (req.gateway.role !== 'admin') return res.status(403).json({ error: 'Không có quyền Admin' });
  const targetId = parseInt(req.params.userId, 10);
  if (targetId === req.gateway.owner_id) return res.status(400).json({ error: 'Không thể xóa chủ sở hữu mạch' });
  await pool.query('DELETE FROM device_members WHERE device_id = $1 AND user_id = $2', [
    req.gateway.device_id,
    targetId,
  ]);
  res.json({ success: true });
});

// ================= API 4 KÊNH RELAY THEO TỪNG GATEWAY =================
app.get('/api/gateways/:deviceId/relays', authMiddleware, gatewayAccessMiddleware, async (req, res) => {
  const { rows } = await pool.query(
    'SELECT * FROM device_relays WHERE device_id = $1 ORDER BY relay_id ASC',
    [req.gateway.device_id]
  );
  res.json(rows);
});

app.post('/api/gateways/:deviceId/relays/add', authMiddleware, gatewayAccessMiddleware, async (req, res) => {
  if (req.gateway.role !== 'admin') return res.status(403).json({ error: 'Chỉ Admin của mạch mới được thêm thiết bị' });
  const ch = parseInt(req.body.relay_id, 10);
  const relay_name = (req.body.relay_name || '').trim();
  if (![1, 2, 3, 4].includes(ch)) return res.status(400).json({ error: 'Kênh Relay không hợp lệ (1-4)' });
  if (!relay_name) return res.status(400).json({ error: 'Vui lòng nhập tên thiết bị' });

  const { rows } = await pool.query(
    `UPDATE device_relays
     SET relay_name = $1, is_added = true, state = false, auto_off_at = NULL, updated_at = NOW()
     WHERE device_id = $2 AND relay_id = $3 RETURNING *`,
    [relay_name, req.gateway.device_id, ch]
  );

  await pool.query(
    'INSERT INTO gateway_action_logs (device_id, actor_email, action_desc) VALUES ($1, $2, $3)',
    [req.gateway.device_id, req.user.email, `Thêm thiết bị "${relay_name}" vào Kênh ${ch}`]
  );
  res.json(rows[0]);
});

app.put('/api/gateways/:deviceId/relays/:relayId/name', authMiddleware, gatewayAccessMiddleware, async (req, res) => {
  if (req.gateway.role !== 'admin') return res.status(403).json({ error: 'Chỉ Admin mới được đổi tên' });
  const ch = parseInt(req.params.relayId, 10);
  const cleanName = (req.body.relay_name || '').trim();
  if (!cleanName) return res.status(400).json({ error: 'Tên thiết bị không được để trống' });

  const { rows } = await pool.query(
    'UPDATE device_relays SET relay_name = $1, updated_at = NOW() WHERE device_id = $2 AND relay_id = $3 RETURNING *',
    [cleanName, req.gateway.device_id, ch]
  );
  await pool.query(
    'INSERT INTO gateway_action_logs (device_id, actor_email, action_desc) VALUES ($1, $2, $3)',
    [req.gateway.device_id, req.user.email, `Đổi tên Kênh ${ch} thành "${cleanName}"`]
  );
  res.json(rows[0]);
});

app.delete('/api/gateways/:deviceId/relays/:relayId', authMiddleware, gatewayAccessMiddleware, async (req, res) => {
  if (req.gateway.role !== 'admin') return res.status(403).json({ error: 'Chỉ Admin mới được gỡ thiết bị' });
  const ch = parseInt(req.params.relayId, 10);
  const { rows } = await pool.query(
    'UPDATE device_relays SET is_added = false, state = false, auto_off_at = NULL, updated_at = NOW() WHERE device_id = $1 AND relay_id = $2 RETURNING *',
    [req.gateway.device_id, ch]
  );
  await pool.query('DELETE FROM gateway_schedules WHERE device_id = $1 AND relay_id = $2', [req.gateway.device_id, ch]);
  await pool.query(
    'INSERT INTO gateway_action_logs (device_id, actor_email, action_desc) VALUES ($1, $2, $3)',
    [req.gateway.device_id, req.user.email, `Gỡ thiết bị tại Kênh ${ch}`]
  );
  res.json(rows[0]);
});

// Bật/tắt thủ công (hủy đếm ngược nếu người dùng tự gạt công tắc)
app.post('/api/gateways/:deviceId/relays/:relayId/toggle', authMiddleware, gatewayAccessMiddleware, async (req, res) => {
  const ch = parseInt(req.params.relayId, 10);
  const { state } = req.body;

  if (req.gateway.role === 'viewer') {
    return res.status(403).json({ error: 'Tài khoản Chỉ xem không được phép điều khiển!' });
  }
  const permCol = `can_relay_${ch}`;
  if (req.gateway.role !== 'admin' && !req.gateway[permCol]) {
    return res.status(403).json({ error: `Bạn chưa được cấp quyền điều khiển Kênh ${ch}!` });
  }

  const devCheck = await pool.query(
    'SELECT is_added, relay_name FROM device_relays WHERE device_id = $1 AND relay_id = $2',
    [req.gateway.device_id, ch]
  );
  if (!devCheck.rows[0]?.is_added) {
    return res.status(400).json({ error: 'Thiết bị này chưa được thêm vào hệ thống!' });
  }

  const { rows } = await pool.query(
    'UPDATE device_relays SET state = $1, auto_off_at = NULL, updated_at = NOW() WHERE device_id = $2 AND relay_id = $3 RETURNING *',
    [!!state, req.gateway.device_id, ch]
  );

  await pool.query(
    'INSERT INTO gateway_action_logs (device_id, actor_email, action_desc) VALUES ($1, $2, $3)',
    [req.gateway.device_id, req.user.email, `${state ? 'BẬT' : 'TẮT'} ${rows[0].relay_name} (Kênh ${ch})`]
  );
  res.json(rows[0]);
});

// Bật thiết bị trong N phút rồi tự động tắt (Countdown Timer)
app.post('/api/gateways/:deviceId/relays/:relayId/timer', authMiddleware, gatewayAccessMiddleware, async (req, res) => {
  const ch = parseInt(req.params.relayId, 10);
  const minutes = parseInt(req.body.minutes, 10);

  if (req.gateway.role === 'viewer') {
    return res.status(403).json({ error: 'Tài khoản Chỉ xem không được phép điều khiển!' });
  }
  const permCol = `can_relay_${ch}`;
  if (req.gateway.role !== 'admin' && !req.gateway[permCol]) {
    return res.status(403).json({ error: `Bạn chưa được cấp quyền điều khiển Kênh ${ch}!` });
  }
  if (!Number.isFinite(minutes) || minutes < 1 || minutes > 1440) {
    return res.status(400).json({ error: 'Thời gian đếm ngược phải từ 1 đến 1440 phút (24 giờ).' });
  }

  const devCheck = await pool.query(
    'SELECT is_added, relay_name FROM device_relays WHERE device_id = $1 AND relay_id = $2',
    [req.gateway.device_id, ch]
  );
  if (!devCheck.rows[0]?.is_added) {
    return res.status(400).json({ error: 'Thiết bị này chưa được thêm vào hệ thống!' });
  }

  const { rows } = await pool.query(
    `UPDATE device_relays
     SET state = true, auto_off_at = NOW() + ($1 * INTERVAL '1 minute'), updated_at = NOW()
     WHERE device_id = $2 AND relay_id = $3 RETURNING *`,
    [minutes, req.gateway.device_id, ch]
  );

  await pool.query(
    'INSERT INTO gateway_action_logs (device_id, actor_email, action_desc) VALUES ($1, $2, $3)',
    [req.gateway.device_id, req.user.email, `BẬT ${rows[0].relay_name} trong ${minutes} phút (tự động tắt sau ${minutes}p)`]
  );
  res.json(rows[0]);
});

// ================= API HẸN GIỜ BẬT LÚC NÀO & TẮT LÚC NÀO =================
app.get('/api/gateways/:deviceId/schedules', authMiddleware, gatewayAccessMiddleware, async (req, res) => {
  const { rows } = await pool.query(
    'SELECT * FROM gateway_schedules WHERE device_id = $1 ORDER BY COALESCE(on_time, off_time) ASC',
    [req.gateway.device_id]
  );
  res.json(rows);
});

app.post('/api/gateways/:deviceId/schedules', authMiddleware, gatewayAccessMiddleware, async (req, res) => {
  if (req.gateway.role === 'viewer') return res.status(403).json({ error: 'Tài khoản Chỉ xem không thể tạo lịch hẹn giờ' });
  const ch = parseInt(req.body.relay_id, 10);
  const onTime = (req.body.on_time || '').trim() || null;
  const offTime = (req.body.off_time || '').trim() || null;

  if (!ch || (!onTime && !offTime)) {
    return res.status(400).json({ error: 'Vui lòng chọn ít nhất Giờ BẬT hoặc Giờ TẮT' });
  }
  if (onTime && offTime && onTime === offTime) {
    return res.status(400).json({ error: 'Giờ BẬT và Giờ TẮT không được trùng nhau' });
  }

  const devCheck = await pool.query(
    'SELECT is_added, relay_name FROM device_relays WHERE device_id = $1 AND relay_id = $2',
    [req.gateway.device_id, ch]
  );
  if (!devCheck.rows[0]?.is_added) return res.status(400).json({ error: 'Kênh thiết bị này chưa được thêm!' });

  const { rows } = await pool.query(
    `INSERT INTO gateway_schedules (device_id, relay_id, on_time, off_time, enabled)
     VALUES ($1, $2, $3, $4, true) RETURNING *`,
    [req.gateway.device_id, ch, onTime, offTime]
  );

  const descParts = [];
  if (onTime) descParts.push(`Bật lúc ${onTime}`);
  if (offTime) descParts.push(`Tắt lúc ${offTime}`);

  await pool.query(
    'INSERT INTO gateway_action_logs (device_id, actor_email, action_desc) VALUES ($1, $2, $3)',
    [req.gateway.device_id, req.user.email, `Thêm lịch hẹn ${devCheck.rows[0].relay_name}: ${descParts.join(' • ')}`]
  );
  res.status(201).json(rows[0]);
});

app.put('/api/gateways/:deviceId/schedules/:id/toggle', authMiddleware, gatewayAccessMiddleware, async (req, res) => {
  if (req.gateway.role === 'viewer') return res.status(403).json({ error: 'Không có quyền thao tác' });
  const { rows } = await pool.query(
    'UPDATE gateway_schedules SET enabled = $1 WHERE id = $2 AND device_id = $3 RETURNING *',
    [!!req.body.enabled, parseInt(req.params.id, 10), req.gateway.device_id]
  );
  res.json(rows[0]);
});

app.delete('/api/gateways/:deviceId/schedules/:id', authMiddleware, gatewayAccessMiddleware, async (req, res) => {
  if (req.gateway.role === 'viewer') return res.status(403).json({ error: 'Không có quyền thao tác' });
  await pool.query('DELETE FROM gateway_schedules WHERE id = $1 AND device_id = $2', [
    parseInt(req.params.id, 10),
    req.gateway.device_id,
  ]);
  res.json({ success: true });
});

app.get('/api/gateways/:deviceId/overview', authMiddleware, gatewayAccessMiddleware, async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const devId = req.gateway.device_id;
  const [sensorsRes, relaysRes, logsRes, devRes] = await Promise.all([
    pool.query('SELECT * FROM gateway_sensor_logs WHERE device_id = $1 ORDER BY created_at DESC LIMIT 25', [devId]),
    pool.query('SELECT * FROM device_relays WHERE device_id = $1 ORDER BY relay_id ASC', [devId]),
    pool.query('SELECT * FROM gateway_action_logs WHERE device_id = $1 ORDER BY created_at DESC LIMIT 20', [devId]),
    pool.query(
      `SELECT device_id, device_name, gas_threshold, temp_threshold, auto_ventilation, auto_gas_relay_id,
              net_speed_mbps, rssi, ip_address, last_seen, wifi_ssid, wifi_pending_update
       FROM devices WHERE device_id = $1`,
      [devId]
    ),
  ]);

  res.json({
    gateway: devRes.rows[0],
    permissions: {
      role: req.gateway.role,
      can_relay_1: req.gateway.can_relay_1,
      can_relay_2: req.gateway.can_relay_2,
      can_relay_3: req.gateway.can_relay_3,
      can_relay_4: req.gateway.can_relay_4,
    },
    sensors: sensorsRes.rows.reverse(),
    relays: relaysRes.rows,
    logs: logsRes.rows,
  });
});

app.post('/api/gateways/:deviceId/settings', authMiddleware, gatewayAccessMiddleware, async (req, res) => {
  if (req.gateway.role !== 'admin') return res.status(403).json({ error: 'Chỉ Admin của mạch mới được đổi ngưỡng' });
  const { gas_threshold, temp_threshold, auto_ventilation, auto_gas_relay_id } = req.body;
  const targetRelay = [1, 2, 3, 4].includes(parseInt(auto_gas_relay_id, 10)) ? parseInt(auto_gas_relay_id, 10) : 1;

  const { rows } = await pool.query(
    `UPDATE devices
     SET gas_threshold = $1, temp_threshold = $2, auto_ventilation = $3, auto_gas_relay_id = $4
     WHERE device_id = $5
     RETURNING gas_threshold, temp_threshold, auto_ventilation, auto_gas_relay_id`,
    [gas_threshold, temp_threshold, auto_ventilation, targetRelay, req.gateway.device_id]
  );
  await pool.query(
    'INSERT INTO gateway_action_logs (device_id, actor_email, action_desc) VALUES ($1, $2, $3)',
    [req.gateway.device_id, req.user.email, `Cập nhật ngưỡng: Gas=${gas_threshold}ppm (Bật Kênh ${targetRelay}), Nhiệt=${temp_threshold}°C`]
  );
  res.json(rows[0]);
});

app.post('/api/gateways/:deviceId/wifi', authMiddleware, gatewayAccessMiddleware, async (req, res) => {
  if (req.gateway.role !== 'admin') return res.status(403).json({ error: 'Chỉ Admin của mạch mới được đổi Wi-Fi' });
  const { ssid, password } = req.body;
  if (!ssid || !ssid.trim()) return res.status(400).json({ error: 'Tên Wi-Fi (SSID) không được để trống' });

  await pool.query(
    'UPDATE devices SET wifi_ssid = $1, wifi_password = $2, wifi_pending_update = true WHERE device_id = $3',
    [ssid.trim(), password || '', req.gateway.device_id]
  );
  await pool.query(
    'INSERT INTO gateway_action_logs (device_id, actor_email, action_desc) VALUES ($1, $2, $3)',
    [req.gateway.device_id, req.user.email, `Cập nhật cấu hình Wi-Fi mới cho ESP32: "${ssid.trim()}"`]
  );
  res.json({ success: true });
});

app.get('/api/gateways/:deviceId/export', authMiddleware, gatewayAccessMiddleware, async (req, res) => {
  const { rows } = await pool.query(
    'SELECT id, device_id, temperature, humidity, gas_value, created_at FROM gateway_sensor_logs WHERE device_id = $1 ORDER BY created_at DESC LIMIT 1000',
    [req.gateway.device_id]
  );
  let csv = 'ID,MaMach,NhietDo(C),DoAm(%),KhiGas(ppm),ThoiGian\n';
  rows.forEach((r) => {
    csv += `${r.id},${r.device_id},${r.temperature},${r.humidity},${r.gas_value},${new Date(r.created_at).toISOString()}\n`;
  });
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="baocao_${req.gateway.device_id}.csv"`);
  res.send('\uFEFF' + csv);
});

// ================= API DÀNH RIÊNG CHO PHẦN CỨNG ESP32 =================
app.post('/api/sensors', async (req, res) => {
  try {
    const deviceId = (req.body.device_id || '').trim().toUpperCase();
    if (!deviceId) return res.status(400).json({ error: 'Thiếu device_id' });

    const devRes = await pool.query('SELECT * FROM devices WHERE device_id = $1', [deviceId]);
    if (devRes.rows.length === 0) {
      return res.status(404).json({ error: 'Mã mạch chưa được kích hoạt trên web' });
    }
    const dev = devRes.rows[0];

    const temp = Number.isFinite(Number(req.body.temperature)) ? Number(req.body.temperature) : 0;
    const hum = Number.isFinite(Number(req.body.humidity)) ? Number(req.body.humidity) : 0;
    const gas = Number.isFinite(Number(req.body.gas_value)) ? Math.round(Number(req.body.gas_value)) : 0;

    const { rows } = await pool.query(
      'INSERT INTO gateway_sensor_logs (device_id, temperature, humidity, gas_value) VALUES ($1, $2, $3, $4) RETURNING *',
      [deviceId, temp, hum, gas]
    );

    if (dev.auto_ventilation && gas >= dev.gas_threshold) {
      const targetRelayId = dev.auto_gas_relay_id || 1;
      const targetRes = await pool.query(
        'SELECT state, relay_name, is_added FROM device_relays WHERE device_id = $1 AND relay_id = $2',
        [deviceId, targetRelayId]
      );
      if (targetRes.rows[0] && targetRes.rows[0].is_added && !targetRes.rows[0].state) {
        await pool.query(
          'UPDATE device_relays SET state = true, auto_off_at = NULL, updated_at = NOW() WHERE device_id = $1 AND relay_id = $2',
          [deviceId, targetRelayId]
        );
        await pool.query(
          'INSERT INTO gateway_action_logs (device_id, actor_email, action_desc) VALUES ($1, $2, $3)',
          [deviceId, 'SYSTEM_AUTO', `Cảnh báo Gas (${gas} ppm >= ${dev.gas_threshold} ppm) -> Tự động BẬT ${targetRes.rows[0].relay_name}`]
        );
      }
    }

    await pool.query("DELETE FROM gateway_sensor_logs WHERE created_at < NOW() - INTERVAL '30 days'");
    res.status(201).json(rows[0]);
  } catch (err) {
    console.error('Lỗi POST /api/sensors:', err.message);
    res.status(500).json({ error: 'Lỗi ghi dữ liệu cảm biến' });
  }
});

app.get('/api/relays', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const deviceId = (req.query.device_id || '').trim().toUpperCase();
  if (!deviceId) return res.status(400).json({ error: 'Thiếu tham số ?device_id=...' });
  const { rows } = await pool.query(
    'SELECT relay_id, relay_name, state, is_added, auto_off_at FROM device_relays WHERE device_id = $1 ORDER BY relay_id ASC',
    [deviceId]
  );
  res.json(rows);
});

app.post('/api/device/status', async (req, res) => {
  try {
    const deviceId = (req.body.device_id || '').trim().toUpperCase();
    if (!deviceId) return res.status(400).json({ error: 'Thiếu device_id' });

    const { net_speed_mbps, rssi, ip_address } = req.body;
    const { rows } = await pool.query(
      `UPDATE devices
       SET connection_mode = 'wifi',
           net_speed_mbps = COALESCE($1, net_speed_mbps),
           rssi = COALESCE($2, rssi),
           ip_address = COALESCE($3, ip_address),
           last_seen = NOW()
       WHERE device_id = $4 RETURNING device_id, last_seen`,
      [net_speed_mbps, rssi, ip_address, deviceId]
    );
    if (rows.length === 0) return res.status(404).json({ error: 'Mã mạch chưa được kích hoạt trên web' });
    res.json(rows[0]);
  } catch (err) {
    console.error('Lỗi POST /api/device/status:', err.message);
    res.status(500).json({ error: 'Lỗi cập nhật trạng thái phần cứng' });
  }
});

app.get('/api/esp32/config', async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const deviceId = (req.query.device_id || '').trim().toUpperCase();
  if (!deviceId) return res.status(400).json({ error: 'Thiếu tham số ?device_id=...' });
  const { rows } = await pool.query(
    'SELECT wifi_ssid AS ssid, wifi_password AS password, wifi_pending_update AS pending_update FROM devices WHERE device_id = $1',
    [deviceId]
  );
  res.json({
    preferred_mode: 'wifi',
    wifi: rows[0] || { ssid: '', password: '', pending_update: false },
  });
});

app.post('/api/esp32/wifi-ack', async (req, res) => {
  const deviceId = (req.body.device_id || req.query.device_id || '').trim().toUpperCase();
  if (!deviceId) return res.status(400).json({ error: 'Thiếu device_id' });
  await pool.query('UPDATE devices SET wifi_pending_update = false WHERE device_id = $1', [deviceId]);
  res.json({ success: true });
});

const port = process.env.PORT || 3000;
app.listen(port, '0.0.0.0', () => {
  console.log(`Smart Home Multi-Gateway Dashboard đang chạy tại cổng ${port}`);
});