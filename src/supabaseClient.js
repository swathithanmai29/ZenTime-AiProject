import { createClient } from '@supabase/supabase-js';

const supabaseUrl = import.meta.env.VITE_SUPABASE_URL;
const supabaseAnonKey = import.meta.env.VITE_SUPABASE_ANON_KEY;

// Only create client if credentials are configured
const isConfigured = supabaseUrl && supabaseAnonKey && supabaseUrl !== 'your_supabase_url';
export const supabase = isConfigured ? createClient(supabaseUrl, supabaseAnonKey) : null;

// Log connection status on load
if (supabase) {
  console.log('✅ Supabase connected:', supabaseUrl);
} else {
  console.warn('⚠️ Supabase NOT connected. URL:', supabaseUrl ? 'set' : 'missing', '| Key:', supabaseAnonKey ? 'set' : 'missing');
}

// Generate or retrieve a stable device ID so we can identify this user without auth
function getDeviceId() {
  let id = localStorage.getItem('zt_device_id');
  if (!id) {
    id = crypto.randomUUID ? crypto.randomUUID() : Math.random().toString(36).slice(2) + Date.now().toString(36);
    localStorage.setItem('zt_device_id', id);
  }
  return id;
}

export const deviceId = getDeviceId();

// ─── Supabase sync helpers ────────────────────────────────────────────────────

/** Save profile to Supabase (upsert by device_id) */
export async function syncProfileToSupabase(profile) {
  if (!supabase) return;
  try {
    const { data, error } = await supabase.from('profiles').upsert({
      device_id: deviceId,
      name: profile.name,
      chronotype: profile.chronotype,
      updated_at: new Date().toISOString(),
    }, { onConflict: 'device_id' });

    if (error) {
      console.error('❌ Supabase profile sync error:', error.message, error);
    } else {
      console.log('✅ Profile synced to Supabase:', profile.name, profile.chronotype);
    }
  } catch (e) {
    console.error('❌ Supabase profile sync failed:', e.message);
  }
}

/** Load profile from Supabase */
export async function loadProfileFromSupabase() {
  if (!supabase) return null;
  try {
    const { data, error } = await supabase
      .from('profiles')
      .select('*')
      .eq('device_id', deviceId)
      .single();

    if (error) {
      console.warn('Supabase profile load:', error.message);
      return null;
    }
    console.log('✅ Profile loaded from Supabase:', data);
    return { name: data.name, chronotype: data.chronotype };
  } catch (e) {
    console.warn('Supabase profile load failed:', e.message);
    return null;
  }
}

/** Save sessions to Supabase (batch insert new ones) */
export async function syncSessionsToSupabase(sessions) {
  if (!supabase) return;
  try {
    // Get existing session count from Supabase to know which ones are new
    const { count, error: countError } = await supabase
      .from('sessions')
      .select('*', { count: 'exact', head: true })
      .eq('device_id', deviceId);

    if (countError) {
      console.error('❌ Supabase session count error:', countError.message);
      return;
    }

    const existingCount = count || 0;
    const newSessions = sessions.slice(existingCount);

    if (newSessions.length === 0) {
      console.log('ℹ️ No new sessions to sync');
      return;
    }

    const rows = newSessions.map(s => ({
      device_id: deviceId,
      task: s.task,
      start_time: s.startTime,
      end_time: s.endTime,
      status: s.status,
      focus: s.focus,
      distraction: s.distraction,
      mood: s.mood,
      energy: s.energy,
      chronotype: s.chronotype,
      session_date: s.date,
    }));

    const { error } = await supabase.from('sessions').insert(rows);
    if (error) {
      console.error('❌ Supabase sessions insert error:', error.message, error);
    } else {
      console.log(`✅ ${rows.length} session(s) synced to Supabase`);
    }
  } catch (e) {
    console.error('❌ Supabase sessions sync failed:', e.message);
  }
}

/** Load all sessions from Supabase */
export async function loadSessionsFromSupabase() {
  if (!supabase) return null;
  try {
    const { data, error } = await supabase
      .from('sessions')
      .select('*')
      .eq('device_id', deviceId)
      .order('created_at', { ascending: true });

    if (error) {
      console.warn('Supabase sessions load error:', error.message);
      return null;
    }

    console.log(`✅ ${data.length} session(s) loaded from Supabase`);

    // Map back to the app's session format
    return data.map(row => ({
      task: row.task,
      startTime: row.start_time,
      endTime: row.end_time,
      status: row.status,
      focus: row.focus,
      distraction: row.distraction,
      mood: row.mood,
      energy: row.energy,
      chronotype: row.chronotype,
      date: row.session_date,
    }));
  } catch (e) {
    console.warn('Supabase sessions load failed:', e.message);
    return null;
  }
}
