const SUPABASE_URL = 'https://aamaqitdoywoplmbkcyy.supabase.co';
const SUPABASE_KEY = ''; // publishable atau anon key saja (biarkan kosong jika masih mode offline)
window.FUNCTIONS_BASE_URL = `${SUPABASE_URL}/functions/v1`;
window.db = window.supabase && SUPABASE_URL && SUPABASE_KEY
  ? window.supabase.createClient(SUPABASE_URL, SUPABASE_KEY)
  : null;
