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

const SUPABASE_URL = (process.env.SUPABASE_URL || '').replace(/\/$/, '');
const SUPABASE_ANON_KEY = process.env.SUPABASE_ANON_KEY || '';
const JWT_SECRET = process.env.JWT_SECRET || 'doan2_smart_home_gateway_secret';

const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// Helper gọi Supabase Auth REST API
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

// ================= KHỞI TẠO & DI TRÚ DATABASE =================
async function initDatabase() {
  try {
    // 1. Bảng người dùng (liên kết Email Supabase Auth + phân quyền 4 kênh Relay)
    await pool.query(`
      CREATE TABLE IF NOT EXISTS users (
        id SERIAL PRIMARY KEY,
        email VARCHAR(150) UNIQUE,
        username VARCHAR(150) UNIQUE NOT NULL,
        password_hash TEXT DEFAULT 'SUPABASE_AUTH',
        full_name VARCHAR(100) NOT NULL,
        role VARCHAR(20) DEFAULT 'viewer',
        can_relay_1 BOOLEAN DEFAULT false,
        can_relay_2 BOOLEAN DEFAULT false,
        can_relay_3 BOOLEAN DEFAULT false,
        can_relay_4 BOOLEAN DEFAULT false,
        created_at TIMESTAMPTZ DEFAULT NOW()
      );
    `);
    await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS email VARCHAR(150) UNIQUE;`).catch(() => {});
    await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS can_relay_3 BOOLEAN DEFAULT false;`).catch(() => {});
    await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS can_relay_4 BOOLEAN DEFAULT false;`).catch(() => {});
    await pool.query(`ALTER TABLE users ALTER COLUMN username TYPE VARCHAR(150);`).catch(() => {});
    await pool.query(`ALTER TABLE users ALTER COLUMN password_hash DROP NOT NULL;`).catch(() => {});

    // 2. Bảng 4 kênh Relay (chỉ kênh nào is_added = true mới hiển thị và sử dụng)
    await pool.query(`
      CREATE TABLE IF NOT EXISTS device_states (
        relay_id INT PRIMARY KEY,
        relay_name VARCHAR(100) NOT NULL,
        state BOOLEAN DEFAULT false,
        is_added BOOLEAN DEFAULT false,
        updated_at TIMESTAMPTZ DEFAULT NOW()
      );
    `);
    await pool.query(`ALTER TABLE device_states ADD COLUMN IF NOT EXISTS is_added BOOLEAN DEFAULT false;`).catch(() => {});

    const defaultRelays = [
      [1, 'Thiết bị Kênh 1'],
      [2, 'Thiết bị Kênh 2'],
      [3, 'Thiết bị Kênh 3'],
      [4, 'Thiết bị Kênh 4'],
    ];
    for (const [id, name] of defaultRelays) {
      await pool.query(
        `INSERT INTO device_states (relay_id, relay_name, state, is_added)
         VALUES ($1, $2, false, false)
         ON CONFLICT (relay_id) DO NOTHING;`,
        [id, name]
      );
    }

    // 3. Bảng dữ liệu cảm biến
    await pool.query(`
      CREATE TABLE IF NOT EXISTS sensor_logs (
        id SERIAL PRIMARY KEY,
        device_id VARCHAR(50) DEFAULT 'esp32_gateway_01',
        temperature REAL DEFAULT 0,
        humidity REAL DEFAULT 0,
        gas_value INT DEFAULT 0,
        created_at TIMESTAMPTZ DEFAULT NOW()
      );
    `);

    // 4. Bảng ngưỡng cảnh báo & kênh Relay tự động bật khi vượt ngưỡng Gas
    await pool.query(`
      CREATE TABLE IF NOT EXISTS system_settings (
        id INT PRIMARY KEY DEFAULT 1,
        gas_threshold INT DEFAULT 600,
        temp_threshold REAL DEFAULT 38.0,
        auto_ventilation BOOLEAN DEFAULT true,
        auto_gas_relay_id INT DEFAULT 1,
        updated_at TIMESTAMPTZ DEFAULT NOW()
      );
    `);
    await pool.query(`ALTER TABLE system_settings ADD COLUMN IF NOT EXISTS auto_gas_relay_id INT DEFAULT 1;`).catch(() => {});
    await pool.query(`INSERT INTO system_settings (id) VALUES (1) ON CONFLICT (id) DO NOTHING;`);

    // 5. Bảng nhật ký thao tác
    await pool.query(`
      CREATE TABLE IF NOT EXISTS action_logs (
        id SERIAL PRIMARY KEY,
        username VARCHAR(150) NOT NULL,
        action_desc TEXT NOT NULL,
        created_at TIMESTAMPTZ DEFAULT NOW()
      );
    `);
    await pool.query(`ALTER TABLE action_logs ALTER COLUMN username TYPE VARCHAR(150);`).catch(() => {});

    // 6. Bảng Hẹn giờ (Schedules)
    await pool.query(`
      CREATE TABLE IF NOT EXISTS schedules (
        id SERIAL PRIMARY KEY,
        relay_id INT NOT NULL,
        action BOOLEAN NOT NULL,
        schedule_time VARCHAR(5) NOT NULL,
        repeat_days VARCHAR(50) DEFAULT 'daily',
        enabled BOOLEAN DEFAULT true,
        last_triggered_date VARCHAR(20),
        created_at TIMESTAMPTZ DEFAULT NOW()
      );
    `);

    // 7. Bảng Trạng thái phần cứng & Mạng (chỉ giữ Wi-Fi)
    await pool.query(`
      CREATE TABLE IF NOT EXISTS gateway_status (
        id INT PRIMARY KEY DEFAULT 1,
        connection_mode VARCHAR(20) DEFAULT 'wifi',
        preferred_mode VARCHAR(20) DEFAULT 'wifi',
        net_speed_mbps REAL DEFAULT 0,
        rssi INT DEFAULT 0,
        ip_address VARCHAR(50) DEFAULT '0.0.0.0',
        last_seen TIMESTAMPTZ DEFAULT NOW()
      );
    `);
    await pool.query(`INSERT INTO gateway_status (id) VALUES (1) ON CONFLICT (id) DO NOTHING;`);

    // 8. Bảng Cấu hình Wi-Fi từ xa cho ESP32
    await pool.query(`
      CREATE TABLE IF NOT EXISTS wifi_config (
        id INT PRIMARY KEY DEFAULT 1,
        ssid VARCHAR(100) DEFAULT '',
        password VARCHAR(100) DEFAULT '',
        pending_update BOOLEAN DEFAULT false,
        updated_at TIMESTAMPTZ DEFAULT NOW()
      );
    `);
    await pool.query(`INSERT INTO wifi_config (id) VALUES (1) ON CONFLICT (id) DO NOTHING;`);

    console.log('[INIT] Toàn bộ Database 4-Relay + Supabase Auth đã sẵn sàng.');
  } catch (err) {
    console.error('Lỗi khởi tạo Database:', err.message);
  }
}
initDatabase();

// ================= BỘ ĐẾM HẸN GIỜ THỜI GIAN THỰC (GIỜ VIỆT NAM) =================
setInterval(async () => {
  try {
    const nowVN = new Date(new Date().toLocaleString('en-US', { timeZone: 'Asia/Ho_Chi_Minh' }));
    const hh = String(nowVN.getHours()).padStart(2, '0');
    const mm = String(nowVN.getMinutes()).padStart(2, '0');
    const currentTime = `${hh}:${mm}`;
    const todayStr = `${nowVN.getFullYear()}-${String(nowVN.getMonth() + 1).padStart(2, '0')}-${String(nowVN.getDate()).padStart(2, '0')}`;

    const { rows } = await pool.query(
      `SELECT s.* FROM schedules s
       JOIN device_states d ON s.relay_id = d.relay_id
       WHERE s.enabled = true AND d.is_added = true AND s.schedule_time = $1
         AND (s.last_triggered_date IS NULL OR s.last_triggered_date != $2)`,
      [currentTime, todayStr]
    );

    for (const sch of rows) {
      await pool.query('UPDATE device_states SET state = $1, updated_at = NOW() WHERE relay_id = $2', [
        sch.action,
        sch.relay_id,
      ]);
      await pool.query('UPDATE schedules SET last_triggered_date = $1 WHERE id = $2', [todayStr, sch.id]);

      const devRes = await pool.query('SELECT relay_name FROM device_states WHERE relay_id = $1', [sch.relay_id]);
      const devName = devRes.rows[0]?.relay_name || `Kênh ${sch.relay_id}`;
      await pool.query('INSERT INTO action_logs (username, action_desc) VALUES ($1, $2)', [
        'SCHEDULER',
        `Hẹn giờ (${currentTime}) -> ${sch.action ? 'BẬT' : 'TẮT'} ${devName}`,
      ]);
    }
  } catch (err) {
    console.error('Lỗi bộ đếm hẹn giờ:', err.message);
  }
}, 20000);

// Middleware xác thực JWT nội bộ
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

app.get('/healthz', (req, res) => res.send('ok'));

// Cung cấp URL/AnonKey công khai cho trang reset password nếu cần
app.get('/api/auth/public-config', (req, res) => {
  res.json({ supabaseUrl: SUPABASE_URL, supabaseAnonKey: SUPABASE_ANON_KEY });
});

// ================= API ĐĂNG KÝ, ĐĂNG NHẬP & QUÊN MẬT KHẨU (SUPABASE AUTH) =================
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

    // Kiểm tra xem hệ thống đã có Admin chưa; nếu chưa thì tài khoản đầu tiên tự lên Admin
    const adminCheck = await pool.query("SELECT id FROM users WHERE role = 'admin' LIMIT 1");
    const isFirstAdmin = adminCheck.rows.length === 0;

    await pool.query(
      `INSERT INTO users (email, username, full_name, role, can_relay_1, can_relay_2, can_relay_3, can_relay_4)
       VALUES ($1, $1, $2, $3, $4, $4, $4, $4)
       ON CONFLICT (email) DO UPDATE SET full_name = EXCLUDED.full_name`,
      [cleanEmail, full_name.trim(), isFirstAdmin ? 'admin' : 'viewer', isFirstAdmin]
    );

    res.status(201).json({
      message: isFirstAdmin
        ? 'Đăng ký thành công! Bạn là Quản trị viên (Admin) đầu tiên của hệ thống.'
        : 'Đăng ký thành công! Bạn có thể đăng nhập ngay (liên hệ Admin để được cấp quyền điều khiển thiết bị).',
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

    let { rows } = await pool.query('SELECT * FROM users WHERE email = $1 OR username = $1', [cleanEmail]);
    if (rows.length === 0) {
      const adminCheck = await pool.query("SELECT id FROM users WHERE role = 'admin' LIMIT 1");
      const isFirstAdmin = adminCheck.rows.length === 0;
      const displayName = authData.user?.user_metadata?.full_name || cleanEmail.split('@')[0];
      const inserted = await pool.query(
        `INSERT INTO users (email, username, full_name, role, can_relay_1, can_relay_2, can_relay_3, can_relay_4)
         VALUES ($1, $1, $2, $3, $4, $4, $4, $4) RETURNING *`,
        [cleanEmail, displayName, isFirstAdmin ? 'admin' : 'viewer', isFirstAdmin]
      );
      rows = inserted.rows;
    }

    const user = rows[0];
    const payload = {
      id: user.id,
      email: user.email || user.username,
      username: user.email || user.username,
      full_name: user.full_name,
      role: user.role,
      can_relay_1: user.can_relay_1,
      can_relay_2: user.can_relay_2,
      can_relay_3: user.can_relay_3,
      can_relay_4: user.can_relay_4,
    };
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
  const { rows } = await pool.query(
    'SELECT id, email, username, full_name, role, can_relay_1, can_relay_2, can_relay_3, can_relay_4 FROM users WHERE id = $1',
    [req.user.id]
  );
  if (!rows[0]) return res.status(401).json({ error: 'Không tìm thấy tài khoản' });
  res.json(rows[0]);
});

// ================= API CHIA SẺ QUYỀN THÀNH VIÊN (4 KÊNH RELAY) =================
app.get('/api/users', authMiddleware, async (req, res) => {
  if (req.user.role !== 'admin') return res.status(403).json({ error: 'Không có quyền Admin' });
  const { rows } = await pool.query(
    'SELECT id, email, username, full_name, role, can_relay_1, can_relay_2, can_relay_3, can_relay_4, created_at FROM users ORDER BY id ASC'
  );
  res.json(rows);
});

// Chia sẻ / cập nhật quyền cho tài khoản đã đăng ký theo Email
app.post('/api/users/share', authMiddleware, async (req, res) => {
  if (req.user.role !== 'admin') return res.status(403).json({ error: 'Không có quyền Admin' });
  const { email, role, can_relay_1, can_relay_2, can_relay_3, can_relay_4 } = req.body;
  if (!email) return res.status(400).json({ error: 'Vui lòng nhập Email tài khoản cần chia sẻ' });

  const cleanEmail = email.trim().toLowerCase();
  const existing = await pool.query('SELECT id FROM users WHERE email = $1 OR username = $1', [cleanEmail]);
  if (existing.rows.length === 0) {
    return res.status(404).json({ error: 'Email này chưa đăng ký tài khoản trên ứng dụng.' });
  }

  const isAdminRole = role === 'admin';
  const { rows } = await pool.query(
    `UPDATE users
     SET role = $1,
         can_relay_1 = $2,
         can_relay_2 = $3,
         can_relay_3 = $4,
         can_relay_4 = $5
     WHERE id = $6
     RETURNING id, email, username, full_name, role, can_relay_1, can_relay_2, can_relay_3, can_relay_4`,
    [
      role,
      isAdminRole ? true : !!can_relay_1,
      isAdminRole ? true : !!can_relay_2,
      isAdminRole ? true : !!can_relay_3,
      isAdminRole ? true : !!can_relay_4,
      existing.rows[0].id,
    ]
  );

  await pool.query('INSERT INTO action_logs (username, action_desc) VALUES ($1, $2)', [
    req.user.email,
    `Cập nhật quyền chia sẻ cho "${cleanEmail}" (${role})`,
  ]);
  res.json(rows[0]);
});

app.put('/api/users/:id/permissions', authMiddleware, async (req, res) => {
  if (req.user.role !== 'admin') return res.status(403).json({ error: 'Không có quyền Admin' });
  const { role, can_relay_1, can_relay_2, can_relay_3, can_relay_4 } = req.body;
  const userId = parseInt(req.params.id, 10);
  const isAdminRole = role === 'admin';

  const { rows } = await pool.query(
    `UPDATE users
     SET role = $1, can_relay_1 = $2, can_relay_2 = $3, can_relay_3 = $4, can_relay_4 = $5
     WHERE id = $6
     RETURNING id, email, username, full_name, role, can_relay_1, can_relay_2, can_relay_3, can_relay_4`,
    [
      role,
      isAdminRole ? true : !!can_relay_1,
      isAdminRole ? true : !!can_relay_2,
      isAdminRole ? true : !!can_relay_3,
      isAdminRole ? true : !!can_relay_4,
      userId,
    ]
  );
  res.json(rows[0]);
});

app.delete('/api/users/:id', authMiddleware, async (req, res) => {
  if (req.user.role !== 'admin') return res.status(403).json({ error: 'Không có quyền Admin' });
  const userId = parseInt(req.params.id, 10);
  if (userId === req.user.id) return res.status(400).json({ error: 'Không thể tự xóa tài khoản đang đăng nhập' });
  await pool.query('DELETE FROM users WHERE id = $1', [userId]);
  res.json({ success: true });
});

// ================= API CẢM BIẾN & TỰ ĐỘNG BẬT 1 TRONG 4 RELAY KHI VƯỢT GAS =================
app.post('/api/sensors', async (req, res) => {
  try {
    const device_id = req.body.device_id || 'esp32_gateway_01';
    const temp = Number.isFinite(Number(req.body.temperature)) ? Number(req.body.temperature) : 0;
    const hum = Number.isFinite(Number(req.body.humidity)) ? Number(req.body.humidity) : 0;
    const gas = Number.isFinite(Number(req.body.gas_value)) ? Math.round(Number(req.body.gas_value)) : 0;

    const { rows } = await pool.query(
      'INSERT INTO sensor_logs (device_id, temperature, humidity, gas_value) VALUES ($1, $2, $3, $4) RETURNING *',
      [device_id, temp, hum, gas]
    );

    const cfgRes = await pool.query('SELECT * FROM system_settings WHERE id = 1');
    const cfg = cfgRes.rows[0];
    if (cfg && cfg.auto_ventilation && gas >= cfg.gas_threshold) {
      const targetRelayId = cfg.auto_gas_relay_id || 1;
      const targetRes = await pool.query(
        'SELECT state, relay_name, is_added FROM device_states WHERE relay_id = $1',
        [targetRelayId]
      );
      if (targetRes.rows[0] && targetRes.rows[0].is_added && !targetRes.rows[0].state) {
        const devName = targetRes.rows[0].relay_name || `Kênh ${targetRelayId}`;
        await pool.query('UPDATE device_states SET state = true, updated_at = NOW() WHERE relay_id = $1', [
          targetRelayId,
        ]);
        await pool.query('INSERT INTO action_logs (username, action_desc) VALUES ($1, $2)', [
          'SYSTEM_AUTO',
          `Cảnh báo Gas (${gas} ppm >= ${cfg.gas_threshold} ppm) -> Tự động BẬT ${devName} (Kênh ${targetRelayId})`,
        ]);
      }
    }

    await pool.query("DELETE FROM sensor_logs WHERE created_at < NOW() - INTERVAL '30 days'");
    res.status(201).json(rows[0]);
  } catch (err) {
    console.error('Lỗi POST /api/sensors:', err.message);
    res.status(500).json({ error: 'Lỗi ghi dữ liệu cảm biến' });
  }
});

app.get('/api/sensors/latest', authMiddleware, async (req, res) => {
  const { rows } = await pool.query('SELECT * FROM sensor_logs ORDER BY created_at DESC LIMIT 25');
  res.json(rows.reverse());
});

app.get('/api/sensors/export', authMiddleware, async (req, res) => {
  const { rows } = await pool.query(
    'SELECT id, device_id, temperature, humidity, gas_value, created_at FROM sensor_logs ORDER BY created_at DESC LIMIT 1000'
  );
  let csv = 'ID,ThietBi,NhietDo(C),DoAm(%),KhiGas(ppm),ThoiGian\n';
  rows.forEach((r) => {
    csv += `${r.id},${r.device_id},${r.temperature},${r.humidity},${r.gas_value},${new Date(r.created_at).toISOString()}\n`;
  });
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="baocao_smarthome.csv"');
  res.send('\uFEFF' + csv);
});

// ================= API 4 KÊNH RELAY (THÊM / GỠ / ĐỔI TÊN / ĐIỀU KHIỂN) =================
app.get('/api/relays', async (req, res) => {
  const { rows } = await pool.query('SELECT * FROM device_states ORDER BY relay_id ASC');
  res.json(rows);
});

// Thêm/kích hoạt 1 kênh Relay (1..4) với tên tự đặt
app.post('/api/relays/add', authMiddleware, async (req, res) => {
  if (req.user.role !== 'admin') return res.status(403).json({ error: 'Chỉ Admin mới được thêm thiết bị mới' });
  const { relay_id, relay_name } = req.body;
  const ch = parseInt(relay_id, 10);
  if (![1, 2, 3, 4].includes(ch)) return res.status(400).json({ error: 'Kênh Relay không hợp lệ (1-4)' });
  if (!relay_name || !relay_name.trim()) return res.status(400).json({ error: 'Vui lòng nhập tên thiết bị' });

  const cleanName = relay_name.trim();
  const { rows } = await pool.query(
    `UPDATE device_states
     SET relay_name = $1, is_added = true, state = false, updated_at = NOW()
     WHERE relay_id = $2 RETURNING *`,
    [cleanName, ch]
  );

  await pool.query('INSERT INTO action_logs (username, action_desc) VALUES ($1, $2)', [
    req.user.email,
    `Thêm thiết bị "${cleanName}" vào Kênh ${ch}`,
  ]);
  res.json(rows[0]);
});

// Gỡ thiết bị khỏi hệ thống (tắt relay & ẩn khỏi danh sách sử dụng)
app.delete('/api/relays/:id', authMiddleware, async (req, res) => {
  if (req.user.role !== 'admin') return res.status(403).json({ error: 'Chỉ Admin mới được gỡ thiết bị' });
  const ch = parseInt(req.params.id, 10);
  const { rows } = await pool.query(
    `UPDATE device_states
     SET is_added = false, state = false, updated_at = NOW()
     WHERE relay_id = $1 RETURNING *`,
    [ch]
  );
  await pool.query('DELETE FROM schedules WHERE relay_id = $1', [ch]);
  await pool.query('INSERT INTO action_logs (username, action_desc) VALUES ($1, $2)', [
    req.user.email,
    `Gỡ thiết bị tại Kênh ${ch}`,
  ]);
  res.json(rows[0]);
});

app.put('/api/relays/:id/name', authMiddleware, async (req, res) => {
  const relayId = parseInt(req.params.id, 10);
  const { relay_name } = req.body;
  if (!relay_name || !relay_name.trim()) return res.status(400).json({ error: 'Tên thiết bị không được để trống' });
  const cleanName = relay_name.trim();
  const { rows } = await pool.query(
    'UPDATE device_states SET relay_name = $1, updated_at = NOW() WHERE relay_id = $2 RETURNING *',
    [cleanName, relayId]
  );
  await pool.query('INSERT INTO action_logs (username, action_desc) VALUES ($1, $2)', [
    req.user.email,
    `Đổi tên Kênh ${relayId} thành "${cleanName}"`,
  ]);
  res.json(rows[0]);
});

app.post('/api/relays/:id', authMiddleware, async (req, res) => {
  const relayId = parseInt(req.params.id, 10);
  const { state } = req.body;

  const devRes = await pool.query('SELECT * FROM device_states WHERE relay_id = $1', [relayId]);
  if (!devRes.rows[0] || !devRes.rows[0].is_added) {
    return res.status(400).json({ error: 'Thiết bị này chưa được thêm vào hệ thống!' });
  }

  const userRes = await pool.query('SELECT * FROM users WHERE id = $1', [req.user.id]);
  const currentUser = userRes.rows[0];

  if (currentUser.role === 'viewer') return res.status(403).json({ error: 'Tài khoản Chỉ xem không được phép điều khiển!' });

  const permCol = `can_relay_${relayId}`;
  if (currentUser.role !== 'admin' && !currentUser[permCol]) {
    return res.status(403).json({ error: `Chưa được cấp quyền điều khiển Kênh ${relayId}!` });
  }

  const { rows } = await pool.query(
    'UPDATE device_states SET state = $1, updated_at = NOW() WHERE relay_id = $2 RETURNING *',
    [!!state, relayId]
  );

  const deviceName = rows[0]?.relay_name || `Thiết bị Kênh ${relayId}`;
  await pool.query('INSERT INTO action_logs (username, action_desc) VALUES ($1, $2)', [
    currentUser.email || currentUser.username,
    `${state ? 'BẬT' : 'TẮT'} ${deviceName} (Kênh ${relayId})`,
  ]);

  res.json(rows[0]);
});

// ================= API HẸN GIỜ (SCHEDULES CHO TỪNG RELAY) =================
app.get('/api/schedules', authMiddleware, async (req, res) => {
  const { rows } = await pool.query('SELECT * FROM schedules ORDER BY schedule_time ASC');
  res.json(rows);
});

app.post('/api/schedules', authMiddleware, async (req, res) => {
  if (req.user.role === 'viewer') return res.status(403).json({ error: 'Tài khoản Chỉ xem không thể tạo lịch hẹn giờ' });
  const { relay_id, action, schedule_time } = req.body;
  const ch = parseInt(relay_id, 10);
  if (!ch || !schedule_time) return res.status(400).json({ error: 'Thiếu thông tin hẹn giờ' });

  const devCheck = await pool.query('SELECT is_added, relay_name FROM device_states WHERE relay_id = $1', [ch]);
  if (!devCheck.rows[0]?.is_added) {
    return res.status(400).json({ error: 'Kênh thiết bị này chưa được thêm!' });
  }

  const { rows } = await pool.query(
    `INSERT INTO schedules (relay_id, action, schedule_time, enabled) VALUES ($1, $2, $3, true) RETURNING *`,
    [ch, !!action, schedule_time]
  );
  await pool.query('INSERT INTO action_logs (username, action_desc) VALUES ($1, $2)', [
    req.user.email,
    `Thêm lịch hẹn: ${action ? 'BẬT' : 'TẮT'} ${devCheck.rows[0].relay_name} lúc ${schedule_time}`,
  ]);
  res.status(201).json(rows[0]);
});

app.put('/api/schedules/:id/toggle', authMiddleware, async (req, res) => {
  if (req.user.role === 'viewer') return res.status(403).json({ error: 'Không có quyền thao tác' });
  const { enabled } = req.body;
  const { rows } = await pool.query('UPDATE schedules SET enabled = $1 WHERE id = $2 RETURNING *', [
    !!enabled,
    parseInt(req.params.id, 10),
  ]);
  res.json(rows[0]);
});

app.delete('/api/schedules/:id', authMiddleware, async (req, res) => {
  if (req.user.role === 'viewer') return res.status(403).json({ error: 'Không có quyền thao tác' });
  await pool.query('DELETE FROM schedules WHERE id = $1', [parseInt(req.params.id, 10)]);
  res.json({ success: true });
});

// ================= API PHẦN CỨNG: CHỈ GIỮ KẾT NỐI WI-FI =================
app.post('/api/device/status', async (req, res) => {
  try {
    const { net_speed_mbps, rssi, ip_address } = req.body;
    const { rows } = await pool.query(
      `UPDATE gateway_status
       SET connection_mode = 'wifi',
           preferred_mode = 'wifi',
           net_speed_mbps = COALESCE($1, net_speed_mbps),
           rssi = COALESCE($2, rssi),
           ip_address = COALESCE($3, ip_address),
           last_seen = NOW()
       WHERE id = 1 RETURNING *`,
      [net_speed_mbps, rssi, ip_address]
    );
    res.json(rows[0]);
  } catch (err) {
    console.error('Lỗi POST /api/device/status:', err.message);
    res.status(500).json({ error: 'Lỗi cập nhật trạng thái phần cứng' });
  }
});

app.get('/api/device/status', authMiddleware, async (req, res) => {
  const { rows } = await pool.query('SELECT * FROM gateway_status WHERE id = 1');
  res.json(rows[0]);
});

// ================= API CÀI ĐẶT WI-FI TỪ XA CHO ESP32 =================
app.get('/api/device/wifi', authMiddleware, async (req, res) => {
  const { rows } = await pool.query('SELECT ssid, pending_update, updated_at FROM wifi_config WHERE id = 1');
  res.json(rows[0]);
});

app.post('/api/device/wifi', authMiddleware, async (req, res) => {
  if (req.user.role !== 'admin') return res.status(403).json({ error: 'Chỉ Admin mới được đổi Wi-Fi ESP32' });
  const { ssid, password } = req.body;
  if (!ssid || !ssid.trim()) return res.status(400).json({ error: 'Tên Wi-Fi (SSID) không được để trống' });

  const { rows } = await pool.query(
    `UPDATE wifi_config SET ssid = $1, password = $2, pending_update = true, updated_at = NOW() WHERE id = 1 RETURNING ssid, pending_update, updated_at`,
    [ssid.trim(), password || '']
  );
  await pool.query('INSERT INTO action_logs (username, action_desc) VALUES ($1, $2)', [
    req.user.email,
    `Cập nhật cấu hình Wi-Fi mới cho ESP32: "${ssid.trim()}"`,
  ]);
  res.json(rows[0]);
});

app.get('/api/esp32/config', async (req, res) => {
  const wifiRes = await pool.query('SELECT ssid, password, pending_update FROM wifi_config WHERE id = 1');
  res.json({
    preferred_mode: 'wifi',
    wifi: wifiRes.rows[0] || { ssid: '', password: '', pending_update: false },
  });
});

app.post('/api/esp32/wifi-ack', async (req, res) => {
  await pool.query('UPDATE wifi_config SET pending_update = false WHERE id = 1');
  res.json({ success: true });
});

// ================= API NGƯỠNG & NHẬT KÝ =================
app.get('/api/settings', authMiddleware, async (req, res) => {
  const { rows } = await pool.query('SELECT * FROM system_settings WHERE id = 1');
  res.json(rows[0]);
});

app.post('/api/settings', authMiddleware, async (req, res) => {
  if (req.user.role !== 'admin') return res.status(403).json({ error: 'Chỉ Admin mới được đổi ngưỡng hệ thống' });
  const { gas_threshold, temp_threshold, auto_ventilation, auto_gas_relay_id } = req.body;
  const targetRelay = [1, 2, 3, 4].includes(parseInt(auto_gas_relay_id, 10)) ? parseInt(auto_gas_relay_id, 10) : 1;

  const { rows } = await pool.query(
    `UPDATE system_settings
     SET gas_threshold = $1, temp_threshold = $2, auto_ventilation = $3, auto_gas_relay_id = $4, updated_at = NOW()
     WHERE id = 1 RETURNING *`,
    [gas_threshold, temp_threshold, auto_ventilation, targetRelay]
  );
  await pool.query('INSERT INTO action_logs (username, action_desc) VALUES ($1, $2)', [
    req.user.email,
    `Cập nhật ngưỡng: Gas=${gas_threshold}ppm (Bật Kênh ${targetRelay}), Nhiệt=${temp_threshold}°C`,
  ]);
  res.json(rows[0]);
});

app.get('/api/logs', authMiddleware, async (req, res) => {
  const { rows } = await pool.query('SELECT * FROM action_logs ORDER BY created_at DESC LIMIT 20');
  res.json(rows);
});

const port = process.env.PORT || 3000;
app.listen(port, '0.0.0.0', () => {
  console.log(`Smart Home Gateway Dashboard đang chạy tại cổng ${port}`);
});