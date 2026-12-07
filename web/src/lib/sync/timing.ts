// Timing of the sync rules. The server's are in internal/room/timing.go.

// Drift under this is left alone.
export const DRIFT_IGNORE_MS = 200;
// Drift up to this is fixed by nudging playbackRate; beyond it, the video seeks. The server's
// CaughtUpMs matches it.
export const DRIFT_SEEK_MS = 1000;
// playbackRate nudge: NUDGE_SMALL below NUDGE_BIG_FROM_MS of drift, NUDGE_BIG from there.
export const NUDGE_SMALL = 0.05;
export const NUDGE_BIG = 0.1;
export const NUDGE_BIG_FROM_MS = 500;
// A nudge under way stops once the drift is under this, not DRIFT_IGNORE_MS: a gap, so a drift near
// DRIFT_IGNORE_MS doesn't start and stop the nudge over and over.
export const NUDGE_STOP_MS = 100;
// A seek lands where the room will be once the video moves again, by what the device's last seeks
// cost it (an iPhone: about 1 s). That lead is learned once the video has moved SEEK_MOVED_MS past
// where it landed; until then, no other correction. A lead is never more than SEEK_LEAD_MAX_MS, and a
// video that hasn't moved after SEEK_GIVE_UP_MS teaches nothing. The server's SeekLeadMaxMs matches
// SEEK_LEAD_MAX_MS.
export const SEEK_MOVED_MS = 250;
export const SEEK_LEAD_MAX_MS = 3000;
export const SEEK_GIVE_UP_MS = 5000;
// The clock offset comes from the lowest-RTT ping of this many recent ones.
export const CLOCK_SAMPLES = 10;

// The socket pings this often: the heartbeat, and a clock sample. The server drops a socket silent
// for 10 s (HeartbeatTimeoutMs in internal/room/timing.go).
export const PING_EVERY_MS = 3000;
// No pong for this long: the connection is dead, even if the browser hasn't noticed.
export const PONG_TIMEOUT_MS = 10000;
// Not open after this long: the socket is stuck opening, and the page gives up on it and tries again.
export const OPEN_TIMEOUT_MS = 10000;
// Reconnect backoff: the first retry waits RECONNECT_MIN_MS, each next one twice as long, at most
// RECONNECT_MAX_MS.
export const RECONNECT_MIN_MS = 500;
export const RECONNECT_MAX_MS = 10000;

// The player checks its video against the room this often (and on every new state and video event).
export const FOLLOW_EVERY_MS = 250;
// While the room plays, the player reports its status and position at least this often.
export const STATUS_EVERY_MS = 2000;
// A seek counts as loading unless this much video past its spot is loaded already.
export const SEEK_LOADED_AHEAD_MS = 2000;
// How long a note of what someone did ("Alice paused") stays up.
export const DID_NOTE_MS = 2000;
// The host counts as offline once the socket has been down this long, so a blip that reconnects at
// once never says so.
export const OFFLINE_NOTE_MS = 2000;
// After a network error, the player loads the video again this much later.
export const MEDIA_RETRY_MS = 2000;
