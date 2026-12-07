// How to bring the video back to where the room is.
import {
	DRIFT_IGNORE_MS,
	DRIFT_SEEK_MS,
	NUDGE_BIG,
	NUDGE_BIG_FROM_MS,
	NUDGE_SMALL,
	NUDGE_STOP_MS,
	SEEK_GIVE_UP_MS,
	SEEK_LEAD_MAX_MS,
	SEEK_MOVED_MS
} from './timing';
import { running, target, type PlayState } from './state';

// Correction is the playbackRate to set, and where to seek, if the video should.
export type Correction = { rate: number; seekTo?: number };

// correct compares the video's position with the room's (targetMs): small drift is ignored, medium
// drift nudges playbackRate, large drift seeks. A nudge under way (rate, the video's playbackRate now)
// keeps its rate until the drift is under NUDGE_STOP_MS: every change of rate makes iPhone Safari stall
// a moment. Switching between the two nudges at NUDGE_BIG_FROM_MS cost it more than the nudge won, and
// stopping where a nudge starts flips the rate on and off while the drift sits at DRIFT_IGNORE_MS.
// A seek aims leadMs past the room: where it will be once the video moves again (see learnLead).
export function correct(videoMs: number, targetMs: number, rate = 1, leadMs = 0): Correction {
	const drift = videoMs - targetMs; // > 0: ahead
	const size = Math.abs(drift);
	const nudging = drift > 0 ? rate < 1 : rate > 1;
	if (size < (nudging ? NUDGE_STOP_MS : DRIFT_IGNORE_MS)) return { rate: 1 };
	if (size > DRIFT_SEEK_MS) return { rate: 1, seekTo: targetMs + leadMs };
	if (nudging) return { rate };
	const nudge = size < NUDGE_BIG_FROM_MS ? NUDGE_SMALL : NUDGE_BIG;
	return { rate: drift > 0 ? 1 - nudge : 1 + nudge };
}

// Step is what the video should do now: play or pause, at what rate, and where to seek, if at all.
export type Step = Correction & { play: boolean };

// follow says how the video at videoMs follows the room at server time now. A running room plays and
// corrects drift. A paused or waiting one pauses, and seeks when it's off by DRIFT_IGNORE_MS or more:
// a still picture has no rate to nudge. endMs is where the video file itself ends: never aim past it.
// rate is the video's playbackRate now, leadMs how far ahead a seek of a running room aims. A lead that
// would pass endMs is dropped: the last seconds still play.
export function follow(s: PlayState, now: number, videoMs: number, endMs = Infinity, rate = 1, leadMs = 0): Step {
	const t = Math.min(target(s, now), endMs);
	if (running(s)) return { play: true, ...correct(videoMs, t, rate, t + leadMs > endMs ? 0 : leadMs) };
	return Math.abs(videoMs - t) < DRIFT_IGNORE_MS ? { play: false, rate: 1 } : { play: false, rate: 1, seekTo: t };
}

// Landing is a seek of a running room on its way: when it went (sinceMs), the room it aimed at
// (originMs, see origin), whether its spot was loaded already (learn: only then does it show what a
// seek costs, not how long the network took), and where the video first stood once the seek was done
// (fromMs, video time; the player fills it in).
export type Landing = { sinceMs: number; originMs: number; learn: boolean; fromMs?: number };

// origin is where a running room was at server time 0. It changes only when the room jumps: a seek,
// or the server's state replacing ours.
export function origin(s: PlayState): number {
	return s.positionMs - s.atMs;
}

// landed says where a seek is at time now, with the room at s and the video at videoMs: still on its
// way ('wait': correct nothing yet, the drift isn't real), playing again ('moved': learn from the drift
// now), or gone ('lost': the room jumped by more than DRIFT_SEEK_MS since, or the video never moved).
// Movement counts from fromMs, not from where the seek aimed: a browser may land a little early. A seek
// takes an iPhone about 1 s, and seeking again sooner loops: each one lands 1 s behind.
export function landed(l: Landing, s: PlayState, now: number, videoMs: number): 'wait' | 'moved' | 'lost' {
	if (Math.abs(origin(s) - l.originMs) > DRIFT_SEEK_MS) return 'lost';
	if (l.fromMs !== undefined && videoMs >= l.fromMs + SEEK_MOVED_MS) return 'moved';
	return now - l.sinceMs > SEEK_GIVE_UP_MS ? 'lost' : 'wait';
}

// learnLead is the next seek's lead, from the lead the last one had and the drift once the video moved
// again: behind, the next seek aims further ahead; ahead, less far.
export function learnLead(leadMs: number, driftMs: number): number {
	return Math.min(Math.max(leadMs - driftMs, 0), SEEK_LEAD_MAX_MS);
}
