// What this player reports to the room. Status is never a command: it can make the room wait, but only
// our own controls play, pause or seek.
import type { Status } from '$lib/protocol';
import { SEEK_LOADED_AHEAD_MS, STATUS_EVERY_MS } from './timing';

// Facts is what the page knows about its player.
export type Facts = {
	joined: boolean; // pressed "Tap to join"
	blocked: boolean; // the browser refused play(), even muted: it needs a fresh tap
	cantPlay: boolean; // this device can't decode the video
	hidden: boolean; // tab hidden or app in the background
	seeking: boolean;
	seekLoaded: boolean; // the spot it seeks to is loaded already (loadedAt)
	loaded: boolean; // enough data to play on (readyState >= HAVE_FUTURE_DATA)
	shouldPlay: boolean; // people asked the room to play, even while it waits for someone
};

// statusOf is what to report; null before "Tap to join", so a newcomer never blocks the room. A player
// that needs a fresh tap, even to play muted, counts as away: its person isn't watching.
export function statusOf(f: Facts): Status | null {
	if (f.cantPlay) return 'cantPlay';
	if (!f.joined) return null;
	if (f.hidden || f.blocked) return 'away';
	// Loading counts even while the room waits: saying ready then would release the wait at once. A seek
	// into video that's loaded already isn't loading: iPhone Safari takes seconds to finish one (it
	// decodes from the keyframe before) and plays on meanwhile, and the room would wait for it.
	if ((f.seeking && !f.seekLoaded) || (f.shouldPlay && !f.loaded)) return 'buffering';
	return 'ready';
}

// loadedAt says whether the video is loaded at atSec and SEEK_LOADED_AHEAD_MS past it. Not readyState:
// iPhone Safari says HAVE_ENOUGH_DATA at the start of a seek into video it hasn't loaded.
export function loadedAt(buffered: Pick<TimeRanges, 'length' | 'start' | 'end'>, atSec: number): boolean {
	for (let i = 0; i < buffered.length; i++) {
		if (buffered.start(i) <= atSec && buffered.end(i) >= atSec + SEEK_LOADED_AHEAD_MS / 1000) return true;
	}
	return false;
}

// Report is the last status sent, and when (performance.now()).
export type Report = { status: Status; at: number };

// reportDue says whether to send status now: nothing sent yet on this connection, a change, or
// STATUS_EVERY_MS passed while the room runs, so the server knows where the video is.
export function reportDue(last: Report | null, status: Status, now: number, running: boolean): boolean {
	if (!last || last.status !== status) return true;
	return running && now - last.at >= STATUS_EVERY_MS;
}
