import { createClient } from '@supabase/supabase-js';

const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL!;
const supabaseAnonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!;

// supabase-js guards the login token with a browser-wide Web Lock shared by
// every tab of this site. If another tab (or a phone's suspended background
// tab / in-app browser) is holding it, every request in the new tab waits
// 5 seconds for the lock before doing anything: the "stuck on Loading..."
// bug. Run without the cross-tab lock; calls inside one tab are still queued
// by the library, and Supabase tolerates two tabs refreshing at once.
const noTabLock = async <R,>(_name: string, _acquireTimeout: number, fn: () => Promise<R>): Promise<R> => fn();

export const supabase = createClient(supabaseUrl, supabaseAnonKey, { auth: { lock: noTabLock } });
