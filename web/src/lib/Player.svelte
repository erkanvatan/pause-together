<script lang="ts">
	// The room's player: one <video> for the page's life, "Tap to join", our own controls, and the loop
	// that keeps the video with the room. <video> events are status only; only the controls send intents.
	// Subtitles, fullscreen, "Next episode" at the end and the chat live here too, so they work in
	// fullscreen.
	import { onMount, untrack, type Snippet } from 'svelte';
	import { MediaQuery } from 'svelte/reactivity';
	import type { Room, SubtitleChoice, VideoDetail, VideoSummary } from '$lib/api';
	import { jobText } from '$lib/admin';
	import Icon from '$lib/Icon.svelte';
	import { barLayout } from '$lib/layout';
	import {
		codecName,
		episodeCode,
		subtitleLabel,
		subtitleOptions,
		whyUnplayable
	} from '$lib/picker';
	import { loadPlayerPrefs, savePlayerPrefs, SUBTITLE_SIZES } from '$lib/prefs';
	import type { Did, Prepare, RoomState } from '$lib/protocol';
	import { waitText } from '$lib/rooms';
	import type { RoomSocket } from '$lib/socket';
	import { strings } from '$lib/strings';
	import Subtitles from '$lib/Subtitles.svelte';
	import { sameSubtitle, subtitleUrl } from '$lib/subtitles';
	import { follow, landed, learnLead, origin, type Landing, type Step } from '$lib/sync/drift';
	import { local, running, target, type Intent } from '$lib/sync/state';
	import { loadedAt, reportDue, statusOf, type Report } from '$lib/sync/status';
	import { FOLLOW_EVERY_MS, MEDIA_RETRY_MS } from '$lib/sync/timing';
	import { formatTime } from '$lib/time';

	let {
		room,
		detail,
		prepare,
		playState = $bindable(),
		socket,
		userId,
		online,
		offline,
		note,
		missing,
		onpick,
		next,
		nexting,
		onnext,
		chatOpen = $bindable(),
		chatShown,
		heading,
		side,
		overlay
	}: {
		room: Room;
		detail: VideoDetail | null; // the room's video with its tracks; null until loaded
		prepare: Prepare | null;
		playState: RoomState | null; // the server's, or ours applied on top until the next one arrives
		socket: RoomSocket | null;
		userId: number; // this user's, from hello
		online: boolean; // the socket said hello and hasn't dropped since
		offline: boolean; // the socket has been down a while: "Host is offline"; not before the first connect
		note: { did: Did; text: string } | null; // what someone else did: "Alice paused"
		missing: boolean; // the video is gone, with no prepared copy: offer another pick
		onpick: () => void;
		next: VideoSummary | null | undefined; // the next episode, offered at the end; undefined while looked up
		nexting: boolean; // a "Next episode" switch is under way
		onnext: () => Promise<boolean>; // false: it failed, and the page says why
		chatOpen: boolean; // the viewer's choice, followed in landscape
		chatShown: boolean; // what shows: upright, the chat always does
		// The room's title and actions: held upright out of fullscreen, between the video and the chat;
		// elsewhere above the player.
		heading: Snippet<[Room]>;
		// The chat panel: beside the video in landscape, under it in portrait.
		side: Snippet;
		overlay: Snippet; // new chat messages over the video, while the chat is closed
	} = $props();

	// One press of the subtitle timing buttons.
	const offsetStepMs = 250;
	// One press of the skip buttons.
	const skipMs = 10_000;
	// The controls fade after this long without a touch, mouse move or key, while the video plays.
	const controlsHideMs = 3000;
	// How long after a finger that woke the controls lifts they still ignore it.
	const wakeTapMs = 500;

	let wrapper: HTMLDivElement;
	let video: HTMLVideoElement;
	const src = $derived(prepare?.state === 'ready' ? `/stream/${prepare.key}/video.mp4` : '');

	const prefs = loadPlayerPrefs(() => localStorage);
	let volume = $state(prefs.volume);
	let muted = $state(prefs.muted);
	// The browser refused play() with sound, after "Tap to join" (iPhone Safari, after a long pause), so
	// the video plays muted until a tap. Not muted: that's the setting this device keeps.
	let silenced = $state(false);
	const quiet = $derived(muted || silenced); // what the video plays at
	let subtitleSize = $state(prefs.subtitleSize);
	// iPhones ignore volume set from script: the hardware buttons own it. No slider there.
	const volumeWorks = (() => {
		const v = document.createElement('video');
		v.volume = 0.5;
		return v.volume === 0.5;
	})();

	let joined = $state(false); // pressed "Tap to join"
	// A finger taps, a mouse clicks: the join button names the one this device uses.
	const coarse = matchMedia('(pointer: coarse)').matches;
	let blocked = $state(false); // the browser refused play(), even muted: needs a fresh tap
	let hidden = $state(document.hidden);
	let decodeFailed = $state(false); // the video's error event says this device can't decode it
	let retrying = false; // after a network error, until the video loads again
	let retryTimer: ReturnType<typeof setTimeout> | undefined;
	let last: Report | null = null; // the last status sent on this connection
	let landing: Landing | null = null; // the running room's seek on its way
	let seekLead = 0; // how far past the room a seek aims: what this device's seeks cost it
	let shownMs = $state(0); // the room's position, for the seek bar
	let serverMs = $state<number | null>(null); // the server's clock at the last tick; null before a pong
	let dragMs = $state<number | null>(null); // the seek bar's thumb while it's held

	// Why this device can't play the video: the codec check, or the video's own error event.
	const unplayable = $derived(
		whyUnplayable(room.video, (t) => document.createElement('video').canPlayType(t)) ||
			(decodeFailed ? strings.cantPlayHere(codecName(room.video.codecString)) : '')
	);
	const cantPlay = $derived(unplayable !== '');
	// Nothing to play yet, or ever: the copy is still being prepared, or failed, or the video is gone.
	// Or this device can't play it. Play and seek would only move the room's clock over a black box. A
	// room that somehow plays can still be paused, but not from a screen that can't see it.
	const stuck = $derived(missing || src === '' || cantPlay);
	const toggleable = $derived(!!playState && (!stuck || (playState.playing && !cantPlay)));
	const durationMs = $derived(playState?.durationMs ?? 0);

	let subtitlesOpen = $state(false); // the subtitle panel
	let panel = $state<HTMLDivElement>(); // the subtitle panel, while open
	let panelHeight = $state(0); // its height: in fullscreen held upright it pushes the chat down
	const options = $derived(detail ? subtitleOptions(detail) : []);
	const subtitleKey = $derived(
		options.find((o) => sameSubtitle(o.choice, playState?.subtitle ?? null))?.key ?? ''
	);
	const subUrl = $derived(subtitleUrl(playState?.subtitle ?? null, prepare, detail?.sidecars ?? []));
	const offsetMs = $derived(playState?.subtitleOffsetMs ?? 0);
	// Timing moves subtitles that show: with none, there's nothing to move. Reset still clears an
	// offset left from before.
	const timing = $derived(online && !!subUrl);

	// Fullscreen is the wrapper's, so subtitles and controls stay on top. Where the browser can't
	// (iPhone), the wrapper fills the window instead.
	let native = $state(false); // the browser's fullscreen
	let filled = $state(false); // the CSS fill
	const full = $derived(native || filled);
	// Held upright the video is as wide as the screen, and the chat takes the rest under it. Out of
	// fullscreen the video keeps its own height; in fullscreen it takes the upper 40%, the picture in its
	// middle, with black above and below.
	const portrait = new MediaQuery('(orientation: portrait)');
	// The page fits the screen: app.css's `fit` variant, which the layout below follows. Change both.
	const fits = new MediaQuery('(orientation: landscape) and (min-height: 30rem)');
	// The video box fills the player in fullscreen, and where the page fits the screen: the bar stays
	// full width, and the picture sits inside at its own shape, between black bars.
	const fill = $derived(full || fits.current);
	const tall = $derived(full && portrait.current); // fullscreen held upright
	// Held upright the video comes first, right under the header, then the room's title, then the chat.
	const headingInside = $derived(portrait.current && !full);
	let aspect = $state(16 / 9); // the picture's shape, as the video last said
	// On loadedmetadata too: not every browser fires resize for the first size.
	function measure() {
		if (video.videoHeight) aspect = video.videoWidth / video.videoHeight;
	}
	// The control bar lies over the box's foot: held upright it leaves the chat all the height under the
	// picture. Only a short landscape page out of fullscreen (a phone sideways, about 290 px of video)
	// keeps it in the black under the picture, with the same look, and keeps its space while it fades.
	const barOver = $derived(full || fits.current || portrait.current);
	// The subtitle panel lies over the video's foot, above the bar, only on a big landscape screen, in or
	// out of fullscreen. Elsewhere the video is small (a phone, a small window), and the panel with the
	// bar would cover the subtitles its timing is set by, so it goes under the video.
	const wide = new MediaQuery('(min-width: 64rem)');
	const panelOver = $derived(fits.current && wide.current);
	// A phone's keyboard covers the foot of a fullscreen page without making it shorter. The wrapper is
	// padded to the part still in view, so the chat's box sits on top of the keyboard.
	let keyboard = $state({ top: 0, bottom: 0 });

	// The controls step aside while the video plays and nobody touches them: the buttons in the middle
	// and the bar. The subtitle panel stays while it's open. Never while paused, the seek bar is held, the
	// mouse is on the bar, or a key has put the focus on one of them.
	let box: HTMLDivElement; // the video box; a tap on it, not on a control, hides the controls
	let bar: HTMLDivElement; // the control bar, with the subtitle panel when that lies over the video
	let idle = $state(false);
	let idleTimer: ReturnType<typeof setTimeout> | undefined;
	let overBar = $state(false);
	let barHeight = $state(0);
	let boxWidth = $state(0);
	let boxHeight = $state(0);
	// The control a key put the focus on (Tab), which shows a ring. A click or a tap focuses a button too:
	// the controls fade after one as usual, even once a later key press gives it a ring.
	let byKey = false; // the last input was Tab, not a pointer or another key
	let keyFocused: Element | null = null;
	const canFade = $derived(joined && !!playState?.playing && dragMs === null);
	const faded = $derived(idle && canFade && !overBar);
	// A finger on faded controls only wakes them. Chrome on Android picks a tap's target when the finger
	// lifts, when they show again, so without this the tap would also press the one under it: a seek or a
	// pause for the whole room.
	let waking = $state(false);
	let wakingTimer: ReturnType<typeof setTimeout> | undefined;
	// Hiding waits for the fade to end; showing doesn't, or Tab would find them still hidden and skip them.
	// player-fade keeps the fade under reduced motion (app.css).
	const fade = $derived(
		faded
			? 'player-fade invisible opacity-0 transition-[opacity,visibility] duration-300'
			: `player-fade transition-opacity duration-300 ${waking ? 'pointer-events-none!' : ''}`
	);

	// A control a click focused stays focused as it fades: Space would press a button unseen, or do
	// nothing on the seek bar. Let go of it, so Space plays and pauses. Not the volume slider: its arrows
	// change this screen's volume, and would skip the room for everyone without it. Not the subtitle
	// panel: it doesn't fade, and a finger may have just opened one of its lists. A key's focus never
	// fades: it holds the controls up.
	let volumeSlider = $state<HTMLInputElement>(); // only where volume works
	$effect(() => {
		if (!faded) return;
		const a = document.activeElement;
		if (a instanceof HTMLElement && box.contains(a) && a !== volumeSlider && !panel?.contains(a))
			a.blur();
	});

	// Where the room's prepared copy stands, shown in the video box; '' when there's nothing to say, or
	// it's ready.
	const preparing = $derived(prepare ? jobText(prepare) : '');
	// Before the room's first word on the socket the box is black, with nothing to press: say why.
	const connecting = $derived(prepare === null && !offline);

	// At the end the room pauses; a TV episode then offers the next one.
	const atEnd = $derived(
		playState !== null && !playState.playing && durationMs > 0 && playState.positionMs >= durationMs
	);

	// This page waits for "Tap to join": the button in the middle, and what it says.
	const needsTap = $derived(src !== '' && (!joined || blocked));
	const waits = $derived(
		playState && playState.waiting.length > 0 ? waitText(playState.waiting, userId, serverMs, needsTap) : null
	);

	// What a screen reader hears: the room's state changes that show only over the video.
	// Who's behind is the server's word: stale while it's offline.
	const behind = $derived(offline ? [] : (playState?.behind ?? []));

	// What holds the video's middle, one thing at a time, the first that applies. "Waiting for …" is the
	// room's, not this screen's: it can sit under any of them. 'transport' is back, play or pause, forward.
	const middle = $derived.by(() => {
		if (missing) return 'missing';
		// A failed prepare first: it's everyone's, and another pick is what helps.
		if (prepare?.state === 'failed') return 'failed';
		if (cantPlay) return 'cantPlay';
		// Offline, what needs the server is dead or stale: say why where the hands go.
		if (offline) return 'offline';
		if (src === '') return connecting ? 'connecting' : preparing ? 'preparing' : '';
		if (needsTap) return 'tap';
		// While the next episode is still looked up (undefined), neither card: a film's would flash.
		if (atEnd) return next ? 'next' : next === null ? 'end' : '';
		// Only while the room runs: unmuting a paused video unlocks nothing, so the next play() would be
		// refused sound again. Paused, this screen's own play button brings the sound back; waiting for
		// someone, the card waits too.
		if (silenced && playState && running(playState)) return 'sound';
		return playState?.waiting.length ? '' : 'transport';
	});
	// The sound cutting out is heard by nobody: say it.
	const announce = $derived(
		offline
			? strings.hostOffline
			: (waits?.headline ?? note?.text ?? (middle === 'sound' ? strings.playingMuted : ''))
	);
	// Where the subtitles, what holds the middle and the bar's dark fade sit: layout.ts.
	const layout = $derived(
		barLayout({
			tall,
			barOver,
			panelOver: panelOver && subtitlesOpen,
			transport: middle === 'transport',
			barHeight,
			boxWidth,
			boxHeight,
			aspect
		})
	);

	// Only src changes, never the element: a new one may need a fresh tap on iOS.
	$effect(() => {
		const s = src;
		untrack(() => {
			decodeFailed = false;
			retrying = false;
			// What a seek costs depends on the file (bitrate, keyframes): learn it again.
			landing = null;
			seekLead = 0;
			clearTimeout(retryTimer);
			if (s) video.src = s;
			else if (video.hasAttribute('src')) {
				// src="" would load the page itself as video, and fail.
				video.removeAttribute('src');
				video.load();
			}
			tick();
		});
	});

	// The controls get their full time again whenever they start to be allowed to fade: play starts, the
	// seek bar is let go.
	$effect.pre(() => {
		if (canFade) untrack(wake);
	});

	// The server forgets a socket's status when it drops, so a new connection hears it again. The lead
	// was learned against the old connection's clock offset: learn it again.
	$effect(() => {
		if (!online) return;
		last = null;
		landing = null;
		seekLead = 0;
	});

	$effect(() => {
		void playState;
		untrack(tick);
	});

	$effect(() => savePlayerPrefs(() => localStorage, { volume, muted, subtitleSize }));

	// The page behind a CSS fill mustn't scroll.
	$effect(() => {
		document.documentElement.style.overflow = filled ? 'hidden' : '';
		return () => (document.documentElement.style.overflow = '');
	});

	// The visual viewport is the part of the page in view: the keyboard shrinks it, and the browser may
	// scroll it down to the focused box.
	$effect(() => {
		const view = window.visualViewport;
		if (!full || !view) return;
		const fit = () => {
			const r = wrapper.getBoundingClientRect();
			// Pinch zoom shrinks it too, and a zoomed-in page shouldn't squeeze the player. A view as tall as
			// the wrapper has no keyboard: the browser may report the keyboard gone before it scrolls back,
			// and an old offset would hold the player out of place until the next touch.
			const none = Math.abs(view.scale - 1) > 0.01 || view.height >= r.height - 1;
			// How far the view sits below the wrapper's top. The CSS fill is pinned to the top of the page's
			// layout, where offsetTop counts from. Not offsetTop - r.top: iPhone Safari measures r from the
			// view, so r.top already moved up by the scroll, and taking it off again padded the wrapper by
			// twice the scroll, its whole height. The browser's own fullscreen stays put when the view
			// scrolls (Firefox on Android scrolls it after a keyboard blip), so padding it by the scroll
			// would push the chat's box under the keyboard.
			const shift = none || native ? 0 : view.offsetTop;
			const top = Math.max(0, shift);
			const bottom = none ? 0 : Math.max(0, r.height - shift - view.height);
			// Scrolling fires every frame: only a change re-styles the wrapper.
			if (top !== keyboard.top || bottom !== keyboard.bottom) keyboard = { top, bottom };
		};
		// Untracked: fit reads keyboard, and the cleanup below resets it, so a tracked read would re-run
		// this effect on every change, forever.
		untrack(fit);
		view.addEventListener('resize', fit);
		view.addEventListener('scroll', fit);
		// The wrapper's own size too: turned in fullscreen, an iPad resizes the view before the wrapper, so
		// the old, taller wrapper looked like a keyboard, and nothing measured again once it caught up. Its
		// padding can't resize it (fixed to the screen), so this never loops.
		const resized = new ResizeObserver(fit);
		resized.observe(wrapper, { box: 'border-box' });
		return () => {
			resized.disconnect();
			view.removeEventListener('resize', fit);
			view.removeEventListener('scroll', fit);
			keyboard = { top: 0, bottom: 0 };
		};
	});

	onMount(() => {
		const timer = setInterval(tick, FOLLOW_EVERY_MS);
		const visibility = () => {
			hidden = document.hidden;
			tick();
		};
		document.addEventListener('visibilitychange', visibility);
		const fullscreen = () => {
			native = document.fullscreenElement === wrapper;
		};
		document.addEventListener('fullscreenchange', fullscreen);
		screen.orientation?.addEventListener('change', turnFreely);
		return () => {
			clearInterval(timer);
			clearTimeout(retryTimer);
			clearTimeout(idleTimer);
			document.removeEventListener('visibilitychange', visibility);
			document.removeEventListener('fullscreenchange', fullscreen);
			screen.orientation?.removeEventListener('change', turnFreely);
		};
	});

	// tick brings the video to where the room is, and reports this player's status when due.
	function tick() {
		if (!video) return;
		const now = performance.now();
		const server = socket?.clock.serverNow(now) ?? null;
		serverMs = server;
		const s = playState;
		const run = s !== null && running(s);
		const playing = s?.playing ?? false;
		// A running room needs the server's clock; the first pong after a connect brings it.
		if (s && (server !== null || !run)) {
			shownMs = target(s, server ?? 0);
			if (joined && !blocked && !cantPlay && src && !retrying && !video.seeking) {
				// The prepared copy may end a little before the source's duration, which the room goes by.
				const endMs = Number.isFinite(video.duration) ? video.duration * 1000 : Infinity;
				const videoMs = video.currentTime * 1000;
				if (!run || video.paused) landing = null;
				// The first tick after the seek is done: where the video stands before it moves again.
				if (landing) landing.fromMs ??= videoMs;
				// While a seek is on its way, the drift isn't real: correcting it would seek again.
				const seek = landing && landed(landing, s, now, videoMs);
				if (seek !== 'wait') {
					if (seek === 'moved' && landing?.learn) seekLead = learnLead(seekLead, videoMs - shownMs);
					landing = null;
					apply(follow(s, server ?? 0, videoMs, endMs, video.playbackRate, seekLead));
				}
			}
		}
		report(now, playing, run);
	}

	function apply(step: Step) {
		if (!step.play && !video.paused) video.pause();
		// A hidden tab only pauses: the room waits for it soon, and a phone may refuse play() there.
		// Seeking it along would tell the room it keeps up while nobody watches.
		if (hidden) return;
		if (step.seekTo !== undefined) {
			video.currentTime = step.seekTo / 1000;
			landing =
				step.play && playState
					? {
							sinceMs: performance.now(),
							originMs: origin(playState),
							learn: loadedAt(video.buffered, step.seekTo / 1000)
						}
					: null;
		}
		if (video.playbackRate !== step.rate) video.playbackRate = step.rate;
		// Not at the end: play() on an ended video starts over from 0:00.
		if (step.play && video.paused && !video.ended) play();
	}

	// A refused play() mutes the video, and the tick tries again if the room still plays: browsers let a
	// muted video play without a tap, so the room needn't wait for someone who is watching. Refused
	// muted too, it needs a fresh tap.
	function play() {
		// As it was for this call: a tap's play() and the tick's right after both get refused, and the
		// first refusal mutes the video before the second one arrives.
		const wasMuted = video.muted;
		video.play().catch((e: unknown) => {
			// AbortError: a pause came first, which is fine.
			if (!(e instanceof DOMException && e.name === 'NotAllowedError')) return;
			// Hidden, iOS refuses any play(), sound or not. Back in view, the tick tries again. Gone, the
			// room page was left meanwhile.
			if (hidden || !video) return;
			if (wasMuted) {
				blocked = true;
				return;
			}
			silenced = true;
			video.muted = true;
			tick();
		});
	}

	// setMuted is this device's mute, set in a tap: it ends a silenced video, and iOS lets sound start
	// only inside the tap itself, so the video hears it now, not in an effect after.
	function setMuted(m: boolean) {
		silenced = false;
		muted = m;
		video.muted = m;
	}

	function report(now: number, playing: boolean, run: boolean) {
		if (!online || !socket) return;
		const status = statusOf({
			joined,
			blocked,
			cantPlay,
			hidden,
			seeking: video.seeking,
			seekLoaded: loadedAt(video.buffered, video.currentTime),
			loaded: !retrying && video.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA,
			shouldPlay: playing
		});
		if (status === null || !reportDue(last, status, now, run)) return;
		socket.send({ type: 'status', status, positionMs: video.currentTime * 1000 });
		last = { status, at: now };
	}

	// join runs in the tap, so play() counts as the user's: that unlocks sound, and iOS playback. The
	// tick right after pauses again if the room is paused.
	function join() {
		joined = true;
		blocked = false;
		setMuted(muted);
		play();
		tick();
	}

	// togglePlay is the play button. Pressed before "Tap to join", it joins: it's the same tap. A
	// room that already plays then plays on here, rather than pausing for everyone.
	function togglePlay() {
		if (src && !joined) {
			join();
			if (playState?.playing) return;
		}
		// A tap that plays may play with sound: the tick in intent calls play() inside it.
		if (silenced && !playState?.playing) setMuted(muted);
		intent({ type: playState?.playing ? 'pause' : 'play' });
	}

	// intent applies one of our controls at once, and sends it. The server's next state replaces ours.
	function intent(i: Intent) {
		if (!playState || !socket) return;
		const now = socket.clock.serverNow(performance.now());
		if (now !== null) playState = local(playState, i, now);
		socket.send(i);
		// Now, not in the playState effect: iOS lets play() start only inside the tap itself.
		tick();
	}

	// setSubtitle and setOffset change room state for everyone. Shown here at once; the server's next
	// state confirms it.
	function setSubtitle(choice: SubtitleChoice | null) {
		if (!playState || !socket) return;
		playState = { ...playState, subtitle: choice };
		socket.send({ type: 'subtitle', subtitle: choice });
	}

	function setOffset(ms: number) {
		if (!playState || !socket) return;
		playState = { ...playState, subtitleOffsetMs: ms };
		socket.send({ type: 'offset', ms });
	}

	// Typing in chat or a search box. A slider isn't: it's one of the controls.
	function typing(t: Element) {
		return t.closest('input:not([type=range]), textarea, select, [contenteditable]') !== null;
	}

	// Keys for the player, like other video players: Space or K plays and pauses, ← and → skip, J and L
	// skip twice as far, F for fullscreen, C for the subtitle panel, H for chat, M to mute. Never while
	// typing, in a dialog, or for a key something on the page already used. Space stays with a focused
	// button or link, and the arrows with a focused slider.
	function shortcut(e: KeyboardEvent) {
		// A held key repeats: each repeat would be another intent for everyone, or another toggle.
		if (e.defaultPrevented || e.repeat || e.ctrlKey || e.metaKey || e.altKey) return;
		const t = e.target as HTMLElement;
		if (typing(t) || document.querySelector('dialog[open]')) return;
		const key = e.key.length === 1 ? e.key.toLowerCase() : e.key;
		const ready = online && !!playState && !stuck;
		if ((key === ' ' && !t.closest('button, a, input')) || key === 'k') {
			if (online && toggleable) togglePlay();
		} else if ((key === 'ArrowLeft' || key === 'ArrowRight') && !t.closest('input')) {
			if (ready && durationMs > 0) skip(key === 'ArrowLeft' ? -skipMs : skipMs);
		} else if (key === 'j' || key === 'l') {
			if (ready && durationMs > 0) skip(key === 'j' ? -2 * skipMs : 2 * skipMs);
		} else if (key === 'f') toggleFullscreen();
		else if (key === 'c') subtitlesOpen = !subtitlesOpen;
		else if (key === 'h' && !portrait.current) chatOpen = !chatOpen; // upright, the chat can't close
		else if (key === 'm') setMuted(!quiet);
		else return;
		e.preventDefault();
	}

	function wake() {
		idle = false;
		clearTimeout(idleTimer);
		idleTimer = setTimeout(rest, controlsHideMs);
	}

	// Looked at each time, not kept: a focused button that goes away ("Tap to join") takes the focus with
	// it, and Firefox sends no focusout then.
	function held() {
		return keyFocused !== null && keyFocused === document.activeElement;
	}

	function rest() {
		if (held()) return wake();
		clearTimeout(idleTimer);
		idle = true;
	}

	// A finger on the bare video toggles the controls, like a phone's own player; anything else shows them,
	// but "Tap for sound": iPhone Safari drops the click of a tap that makes things appear, so showing the
	// faded controls would cost its tap.
	function pointerDown(e: PointerEvent) {
		const t = e.target as Element;
		if (t.closest('[data-sound]')) return;
		const bare = box.contains(t) && !bar.contains(t) && !t.closest('button, a, input, select');
		if (e.pointerType !== 'mouse' && faded) {
			clearTimeout(wakingTimer);
			waking = true;
		}
		if (e.pointerType !== 'mouse' && bare && !faded) rest();
		else wake();
	}

	function pointerUp() {
		if (waking) wakingTimer = setTimeout(() => (waking = false), wakeTapMs);
	}

	function skip(ms: number) {
		intent({ type: 'seek', positionMs: Math.min(Math.max(shownMs + ms, 0), durationMs) });
	}

	function toggleFullscreen() {
		if (full) exitFullscreen();
		else if (document.fullscreenEnabled) {
			// Firefox: see below. Said before fullscreen, so Firefox never sees it as a play.
			if (navigator.mediaSession) navigator.mediaSession.playbackState = 'playing';
			wrapper.requestFullscreen().catch(() => {
				if (navigator.mediaSession) navigator.mediaSession.playbackState = 'none';
				filled = true;
			});
		} else filled = true;
	}

	// Firefox on Android turns fullscreen video sideways on entering fullscreen and again on every
	// play and pause, over the page's unlock. It goes by the media session's state, and a declared
	// "playing" outranks the video's own. So in fullscreen the page says it's always playing, and
	// Firefox sees no play or pause to act on. The page says so before asking for fullscreen: in a
	// paused room, saying it after would look like a play, and Firefox would turn the screen sideways a
	// second time, after the page's unlock.
	$effect(() => {
		if (!native || !navigator.mediaSession) return;
		navigator.mediaSession.playbackState = 'playing';
		return () => {
			navigator.mediaSession.playbackState = 'none';
		};
	});

	// The screen turns in fullscreen as the phone's own auto-rotate setting says, as on iPhone, which
	// has no lock: the layout follows how the phone is held. But Chrome and Firefox on Android turn
	// fullscreen video sideways and hold it there. The page unlocks the screen, which hands it back to
	// the phone's setting. Not a lock to `any`: that follows the sensor even with auto-rotate off.
	// Chrome locks again on its own on play (Firefox: see above), so the page unlocks once more then,
	// and whenever the screen turns anyway. Where the browser has no lock (iPhone, desktops), nothing
	// happens.
	function turnFreely() {
		if (!native) return;
		try {
			screen.orientation?.unlock?.();
		} catch {
			// A browser with no lock may refuse the unlock too.
		}
	}
	$effect(turnFreely);

	function exitFullscreen() {
		filled = false;
		if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
	}

	// Next keeps fullscreen. Only a failure leaves it: the page says why outside the wrapper.
	async function nextEpisode() {
		if (!(await onnext())) exitFullscreen();
	}

	// The picker opens outside the wrapper, where fullscreen would hide it.
	function pickAnother() {
		exitFullscreen();
		onpick();
	}

	function failed() {
		const code = video.error?.code;
		if (!src || code === undefined) return;
		if (code === MediaError.MEDIA_ERR_DECODE) {
			decodeFailed = true;
			tick();
			return;
		}
		// "Not supported" also comes when the first fetch fails. It's the video's fault only if the
		// server does answer for it.
		if (code === MediaError.MEDIA_ERR_SRC_NOT_SUPPORTED) {
			const s = src;
			fetch(s, { method: 'HEAD' })
				.then((r) => r.ok)
				.catch(() => false)
				.then((served) => {
					if (s !== src) return;
					if (served) {
						decodeFailed = true;
						tick();
					} else retry();
				});
			return;
		}
		retry();
	}

	// retry loads the video again after a network error: bad Wi-Fi, or the host restarting. The tick
	// seeks back to the room.
	function retry() {
		retrying = true;
		tick();
		clearTimeout(retryTimer);
		retryTimer = setTimeout(() => {
			retrying = false;
			video.load();
			tick();
		}, MEDIA_RETRY_MS);
	}
</script>

<svelte:window
	onpointerdowncapture={() => {
		// Capture: before the player's own handler, which may ask held().
		byKey = false;
		keyFocused = null;
	}}
	onkeydown={(e) => {
		// Tab moves the focus. Not Alt or Cmd: Alt+Tab to another window and back focuses the clicked button
		// again.
		byKey = e.key === 'Tab' && !e.altKey && !e.ctrlKey && !e.metaKey;
		// Typing isn't asking for the controls. Tab is, even from the chat's box: it may lead into them, and
		// faded controls can't take the focus.
		if (!typing(e.target as Element) || e.key === 'Tab') wake();
		if (e.key === 'Escape') filled = false;
		shortcut(e);
	}}
/>

<!-- The subtitle panel: a strip above the bar, or under the video. -->
{#snippet subtitlePanel()}
	{#if subtitlesOpen}
		<div
			bind:this={panel}
			bind:clientHeight={panelHeight}
			class="pointer-events-auto relative z-10 flex flex-wrap items-center gap-x-8 gap-y-2 border-t border-line bg-dusk px-3 py-2 text-sm"
		>
			<!-- Subtitle and timing change the room for everyone; size, only this screen. Said, so a guest
			fixing their own view doesn't move everyone's. -->
			<div
				role="group"
				aria-labelledby="subs-everyone"
				class="flex max-w-full min-w-0 flex-wrap items-center gap-x-5 gap-y-2"
			>
				<span id="subs-everyone" class="font-semibold">{strings.forEveryone}</span>
				<label class="flex max-w-full min-w-0 items-center gap-2">
					<span class="text-haze">{strings.subtitle}</span>
					<select
						value={subtitleKey}
						disabled={!online || !playState}
						onchange={(e) =>
							setSubtitle(options.find((o) => o.key === e.currentTarget.value)?.choice ?? null)}
						class="field max-w-full min-w-0 py-1"
					>
						<option value="">{strings.subtitleOff}</option>
						{#each options as o (o.key)}
							{@const notInCopy =
								'stream' in o.choice &&
								prepare?.state === 'ready' &&
								!prepare.subtitles.includes(o.choice.stream)}
							{@const why = o.unavailable
								? (strings.subtitleUnavailable[o.unavailable] ?? o.unavailable)
								: notInCopy
									? strings.notInCopy
									: ''}
							<option value={o.key} disabled={why !== ''}>
								{why ? strings.withNote(subtitleLabel(o, options), why) : subtitleLabel(o, options)}
							</option>
						{/each}
					</select>
				</label>
				<div class="flex items-center gap-1">
					<span class="mr-1 text-haze">{strings.subtitleTiming}</span>
					<button
						onclick={() => setOffset(offsetMs - offsetStepMs)}
						disabled={!timing}
						aria-label={strings.subtitleSooner(offsetStepMs / 1000)}
						title={strings.subtitleSooner(offsetStepMs / 1000)}
						class="btn btn-quiet btn-small w-11 px-0"
					>
						−
					</button>
					<span class="w-16 text-center tabular-nums">{strings.subtitleOffset(offsetMs)}</span>
					<button
						onclick={() => setOffset(offsetMs + offsetStepMs)}
						disabled={!timing}
						aria-label={strings.subtitleLater(offsetStepMs / 1000)}
						title={strings.subtitleLater(offsetStepMs / 1000)}
						class="btn btn-quiet btn-small w-11 px-0"
					>
						+
					</button>
					{#if offsetMs !== 0}
						<button
							onclick={() => setOffset(0)}
							disabled={!online || !playState}
							class="btn btn-small px-2 font-normal text-haze hover:text-moonlight"
						>
							{strings.reset}
						</button>
					{/if}
				</div>
			</div>
			<div role="group" aria-labelledby="subs-screen" class="flex items-center gap-x-5">
				<span id="subs-screen" class="font-semibold">{strings.onThisScreen}</span>
				<label class="flex items-center gap-2">
					<span class="text-haze">{strings.subtitleSize}</span>
					<select bind:value={subtitleSize} class="field py-1">
						{#each SUBTITLE_SIZES as size (size)}
							<option value={size}>{strings.subtitleSizes[size]}</option>
						{/each}
					</select>
				</label>
			</div>
		</div>
	{/if}
{/snippet}

<!-- A problem that holds the video's middle: what happened, what's left to do, and maybe another pick.
Compact on a phone's small video box, so it never spills out of it. -->
{#snippet notice(headline: string, why: string, error: boolean, pick: boolean)}
	<div
		class="flex max-w-md flex-col items-center gap-4 rounded-panel bg-dusk/90 p-5 @max-md:gap-2 @max-md:p-3"
	>
		<p class="text-lg break-words text-balance {error ? 'text-ember' : ''}">{headline}</p>
		<p class="break-words @max-md:text-sm">{why}</p>
		{#if pick}
			<button onclick={pickAnother} disabled={!online} class="btn btn-primary">
				{strings.pickAnother}
			</button>
		{/if}
	</div>
{/snippet}

{#if !headingInside}
	{@render heading(room)}
{/if}

<!-- Clipped, not overflow-hidden: a hidden box still scrolls from code, and iPhone Safari scrolls it to
bring the chat's box above the keyboard, then leaves the player scrolled out of place. A clipped box
can't scroll at all. -->
<div
	bind:this={wrapper}
	style:padding-top={keyboard.top ? `${keyboard.top}px` : undefined}
	style:padding-bottom={keyboard.bottom ? `${keyboard.bottom}px` : undefined}
	class="flex overflow-clip bg-black portrait:flex-col {full
		? 'fixed inset-0 z-30 h-dvh'
		: `max-sm:-mx-4 min-h-0 fit:flex-1 sm:rounded-panel portrait:flex-1`}"
>
	<!-- In portrait, the video keeps its own height and the chat takes the rest; in fullscreen the video
	takes the upper 40% plus the subtitle panel. The panel pushes the chat down, and the video stays put
	to show the subtitles it times. The pointer handlers only show and hide the controls; the buttons
	inside do the rest. No text selection or iOS callout: a long press on the video would select a
	subtitle or button label. Chat stays selectable. -->
	<!-- svelte-ignore a11y_no_static_element_interactions -->
	<div
		onpointerdown={pointerDown}
		onpointerup={pointerUp}
		onpointercancel={pointerUp}
		onpointermove={(e) => e.pointerType === 'mouse' && wake()}
		onpointerleave={(e) => e.pointerType === 'mouse' && rest()}
		onfocusin={(e) => {
			const t = e.target as Element;
			// Coming back from another window focuses the same control again: it keeps its hold.
			if (byKey) keyFocused = t;
			else if (keyFocused !== t) keyFocused = null;
		}}
		onfocusout={() => {
			if (document.hasFocus()) keyFocused = null;
		}}
		style:flex={tall ? `0 1 calc(40% + ${subtitlesOpen ? panelHeight : 0}px)` : undefined}
		class="relative flex min-w-0 flex-1 flex-col select-none [-webkit-touch-callout:none] {full
			? 'portrait:min-h-0'
			: 'portrait:flex-none'}"
	>
		<!-- The container for the subtitles' and pills' sizes. Not the wrapper: it holds the chat too.
		They size to --picture, the picture's width: a filled box is wider than the picture when the
		screen is wider than its shape. Its cqi and cqh resolve where it's used, so nothing that uses it
		may sit in a container of its own. A filled box holds the video absolutely, not by a percentage
		height: the page's height is only a min-height, which a percentage can't resolve against in every
		browser. -->
		<div
			bind:this={box}
			bind:clientWidth={boxWidth}
			bind:clientHeight={boxHeight}
			style:padding-bottom={barOver ? undefined : `${barHeight}px`}
			style:--picture={fill
				? `min(100cqi, 100cqh * ${aspect})`
				: `min(100cqi, 100cqi * 9 / 16 * ${aspect})` /* the video's aspect-video box */}
			class="relative {fill ? 'min-h-0 flex-1 [container-type:size]' : '@container'} {faded
				? 'cursor-none'
				: ''}"
		>
			<video
				bind:this={video}
				bind:volume
				playsinline
				preload="metadata"
				disablepictureinpicture
				disableremoteplayback
				onerror={failed}
				onwaiting={tick}
				onplaying={() => {
					turnFreely();
					tick();
				}}
				onseeking={tick}
				onseeked={tick}
				oncanplay={tick}
				onpause={tick}
				onloadedmetadata={() => {
					measure();
					tick();
				}}
				onresize={measure}
				class={fill ? 'absolute inset-0 size-full object-contain' : 'aspect-video w-full'}
			></video>

			{#if src && !cantPlay}
				<Subtitles
					url={subUrl}
					{offsetMs}
					size={subtitleSize}
					videoMs={() => video.currentTime * 1000}
					lift={layout.lift}
				/>
			{/if}

			<!-- The end cards sit on black, not on whatever the last frame happens to be. -->
			{#if middle === 'next' || middle === 'end'}
				<div class="fade-out-video absolute inset-0 bg-black"></div>
			{/if}

			<!-- What holds the middle centers above the bar, never under it; in fullscreen held upright the
			transport centers on the picture. A card taller than that room (on a phone held upright, a short
			video) scrolls there: the bar never steps aside, so exit fullscreen and mute stay in reach. -->
			<div
				style:bottom="{layout.middleBottom}px"
				class="absolute inset-0 flex flex-col items-center overflow-x-hidden overflow-y-auto p-4 text-center @max-md:p-2"
			>
				<!-- Auto margins center it, and unlike centering keep its top in reach when it's too tall. -->
				<div class="my-auto flex w-full flex-col items-center gap-3">
					{#if middle === 'transport'}
						<div
							class="flex items-center gap-6 sm:gap-10 {fade}"
						>
							<button
								onclick={() => skip(-skipMs)}
								disabled={!online || durationMs === 0}
								aria-label={strings.skipBack(skipMs / 1000)}
								title={strings.withKey(strings.skipBack(skipMs / 1000), strings.keys.back)}
								class="transport size-12 sm:size-14"
							>
								<Icon name="skip-back" step={skipMs / 1000} class="size-7 sm:size-8" />
							</button>
							<button
								onclick={togglePlay}
								disabled={!online || !playState}
								aria-label={playState?.playing ? strings.pause : strings.play}
								title={strings.withKey(playState?.playing ? strings.pause : strings.play, strings.keys.play)}
								class="transport transport-main size-16 sm:size-20"
							>
								<Icon name={playState?.playing ? 'pause' : 'play'} class="size-8 sm:size-10" />
							</button>
							<button
								onclick={() => skip(skipMs)}
								disabled={!online || durationMs === 0}
								aria-label={strings.skipForward(skipMs / 1000)}
								title={strings.withKey(strings.skipForward(skipMs / 1000), strings.keys.forward)}
								class="transport size-12 sm:size-14"
							>
								<Icon name="skip-forward" step={skipMs / 1000} class="size-7 sm:size-8" />
							</button>
						</div>
					{:else if middle === 'offline'}
						<!-- It stays up while the video plays: this screen is on its own until the host is back. -->
						{@render notice(strings.hostOffline, strings.hostOfflineWhy, false, false)}
					{:else if middle === 'cantPlay'}
						<!-- Unplayable for the server is unplayable for everyone: only another pick helps. -->
						{@const everywhere = room.video.unplayable !== ''}
						{@render notice(
							unplayable,
							everywhere
								? strings.cantPlayAnywhere
								: strings.cantPlayHereWhy(codecName(room.video.codecString)),
							false,
							everywhere
						)}
					{:else if middle === 'failed' && prepare}
						{@render notice(
							strings.prepareFailed,
							strings.prepareFailedWhy[prepare.error] ?? strings.prepareFailedWhy.failed,
							true,
							true
						)}
					{:else if middle === 'tap'}
						<button onclick={join} class="btn btn-primary min-h-14 rounded-full px-7 text-lg">
							<Icon name="play" class="size-6" />
							{coarse ? strings.tapToJoin : strings.clickToJoin}
						</button>
					{:else if middle === 'sound'}
						<!-- It doesn't fade: playing on without sound, the tap is easy to miss. The tick plays
						a video caught paused inside the tap, where sound may start. -->
						<button
							onclick={() => {
								setMuted(muted);
								tick();
							}}
							data-sound
							class="btn btn-primary min-h-14 rounded-full px-7 text-lg"
						>
							<Icon name="volume" class="size-6" />
							{coarse ? strings.tapForSound : strings.clickForSound}
						</button>
					{:else if middle === 'connecting'}
						<!-- Late, so a quick connect never flashes it. -->
						<p class="pill appear-late">{strings.gettingReady}</p>
					{:else if middle === 'preparing'}
						<div class="flex w-full max-w-64 flex-col items-center gap-3 @max-md:gap-1.5">
							<p class="pill whitespace-nowrap tabular-nums">{preparing}</p>
							{#if prepare?.state === 'running'}
								<div class="h-1 w-full overflow-hidden rounded-full bg-dusk">
									<div class="h-full bg-lamp" style:width="{prepare.progress * 100}%"></div>
								</div>
							{/if}
							<p class="text-sm text-balance text-haze">{strings.preparingWhy}</p>
						</div>
					{:else if middle === 'next' && next}
						<!-- An episode's end gets its own title card too: the evening may go on, or stop here. -->
						<div class="flex max-w-full flex-col items-center gap-4 @max-md:gap-2">
							<p class="font-display text-3xl font-bold @max-md:text-2xl">
								{strings.episodeEnded(episodeCode(room.video))}
							</p>
							<div class="flex max-w-full flex-col items-center gap-2">
								<button
									onclick={nextEpisode}
									disabled={!online || nexting}
									class="btn btn-primary max-w-full break-words"
								>
									{strings.nextEpisodeNamed(episodeCode(next), next.episodeTitle)}
								</button>
								<button onclick={pickAnother} disabled={!online} class="btn btn-quiet">
									{strings.watchSomethingElse}
								</button>
							</div>
						</div>
					{:else if middle === 'end'}
						<!-- A film's last frame is the room's last shared moment: a title card, and what's next. -->
						<div class="flex flex-col items-center gap-4 @max-md:gap-2">
							<p class="font-display text-3xl font-bold @max-md:text-2xl">{strings.theEnd}</p>
							<button onclick={pickAnother} disabled={!online} class="btn btn-primary">
								{strings.watchSomethingElse}
							</button>
						</div>
					{:else if middle === 'missing'}
						{@render notice(
							strings.videoMissing,
							strings.videoGone(shownMs >= 1000 ? formatTime(shownMs) : ''),
							true,
							true
						)}
					{/if}
					<!-- Offline, who the room waits for is stale, and "Play anyway" can't reach anyone. -->
					{#if waits && !offline}
						<div
							class="flex max-w-md flex-col items-center gap-4 rounded-panel bg-dusk/90 px-5 py-4 @max-md:gap-2 @max-md:p-3"
						>
							<div class="flex flex-col items-center gap-1">
								<p class="text-lg break-words text-balance">{waits.headline}</p>
								{#each waits.lines as line, i (i)}
									<p class="text-sm break-words text-haze tabular-nums">{line}</p>
								{/each}
							</div>
							<button
								onclick={() => socket?.send({ type: 'playAnyway' })}
								disabled={!online}
								class="btn btn-quiet max-w-full break-words"
							>
								{waits.action}
							</button>
						</div>
					{/if}
				</div>
			</div>

			<div
				class="pointer-events-none absolute top-2 left-2 flex max-w-[70%] flex-col items-start gap-1"
			>
				<!-- Unless the middle says it. -->
				{#if offline && middle !== 'offline'}
					<p class="pill flex animate-[appear_300ms_both] items-center gap-1.5 break-words">
						<Icon name="offline" class="size-[0.9em] shrink-0 text-ember" />{strings.hostOffline}
					</p>
				{/if}
				{#if note}
					<p class="pill flex items-center gap-1.5 break-words">
						{#if note.did === 'pause'}
							<Icon name="pause" class="size-[0.9em] shrink-0 text-lamp" />
						{:else if note.did === 'subtitle' || note.did === 'offset'}
							<Icon name="captions" class="size-[0.9em] shrink-0 text-lamp" />
						{/if}{note.text}
					</p>
				{/if}
				{#each behind as b (b.userId)}
					<p class="pill break-words">{strings.behind(b.name, b.ms)}</p>
				{/each}
				{#if !chatShown}
					{@render overlay()}
				{/if}
			</div>
			<p role="status" class="sr-only">{announce}</p>

			<!-- The control bar, one element in every view, so turning the screen keeps a drag on the seek
			bar, and the focus on a button. Over the box's foot on a dark fade (none in the black under the
			picture, in fullscreen held upright); only a short landscape page out of fullscreen puts it in the
			black under the picture, where the box keeps room for it. Only what shows takes the pointer: the
			faded row must not hold the controls up under a resting mouse. -->
			<div class="pointer-events-none absolute inset-x-0 bottom-0">
				<!-- svelte-ignore a11y_no_static_element_interactions (keeps the controls up under the mouse) -->
				<div
					bind:this={bar}
					bind:clientHeight={barHeight}
					onpointerenter={() => (overBar = true)}
					onpointerleave={() => (overBar = false)}
					class="pointer-events-none"
				>
					<!-- Above the bar, where it shows, so Tab and screen readers meet it in that order. It
					doesn't fade with the bar. -->
					{#if panelOver}
						{@render subtitlePanel()}
					{/if}

					<!-- Laid out by the bar's own width, not the screen's: the chat panel takes part of a wide
					one. A narrow bar puts the seek bar and time on a row of their own, above the buttons. The
					fade's dark top is drawn above the row, not laid out, so it never pushes the panel up. -->
					<div
						class="pointer-events-auto relative @container/bar {layout.shade
							? 'before:pointer-events-none before:absolute before:inset-x-0 before:bottom-full before:h-12 before:bg-linear-to-t before:from-black/60 before:to-transparent bg-linear-to-t from-black/80 to-black/60'
							: ''} {fade}"
					>
						<div class="flex flex-wrap items-center gap-x-1 px-1 py-1 @xl/bar:gap-x-2 @xl/bar:px-2">
							<button
								onclick={togglePlay}
								disabled={!online || !toggleable}
								aria-label={playState?.playing ? strings.pause : strings.play}
								title={strings.withKey(playState?.playing ? strings.pause : strings.play, strings.keys.play)}
								class="icon-btn"
							>
								<Icon name={playState?.playing ? 'pause' : 'play'} />
							</button>
							<div
								class="flex min-w-0 flex-1 items-center gap-3 px-2 @max-xl/bar:order-first @max-xl/bar:basis-full"
							>
								<input
									type="range"
									aria-label={strings.position}
									min="0"
									max={durationMs}
									step="1000"
									value={dragMs ?? shownMs}
									aria-valuetext={strings.positionOf(formatTime(dragMs ?? shownMs), formatTime(durationMs))}
									disabled={!online || durationMs === 0 || stuck}
									oninput={(e) => (dragMs = Number(e.currentTarget.value))}
									onkeydown={(e) => {
										// An arrow skips 10 s, as everywhere else. The slider's own 1 s step would seek the
										// whole room once per press.
										if (e.ctrlKey || e.metaKey || e.altKey) return;
										const back = e.key === 'ArrowLeft' || e.key === 'ArrowDown';
										if (!back && e.key !== 'ArrowRight' && e.key !== 'ArrowUp') return;
										e.preventDefault();
										if (!e.repeat && online && durationMs > 0) skip(back ? -skipMs : skipMs);
									}}
									onchange={(e) => {
										dragMs = null;
										intent({ type: 'seek', positionMs: Number(e.currentTarget.value) });
									}}
									class="h-11 min-w-0 flex-1"
								/>
								<span class="text-sm whitespace-nowrap tabular-nums">
									{formatTime(dragMs ?? shownMs)} / {formatTime(durationMs)}
								</span>
							</div>
							<button
								onclick={() => setMuted(!quiet)}
								aria-label={quiet ? strings.unmute : strings.mute}
								title={strings.withKey(quiet ? strings.unmute : strings.mute, strings.keys.mute)}
								class="icon-btn"
							>
								<Icon name={quiet ? 'muted' : 'volume'} />
							</button>
							{#if volumeWorks}
								<input
									type="range"
									aria-label={strings.volume}
									min="0"
									max="1"
									step="0.05"
									bind:this={volumeSlider}
									value={quiet ? 0 : volume}
									oninput={(e) => {
										// Down to 0 is mute: the volume before it stays, for unmuting.
										const v = Number(e.currentTarget.value);
										if (v > 0) volume = v;
										setMuted(v === 0);
									}}
									aria-valuetext={strings.percent(quiet ? 0 : volume)}
									class="hidden h-11 w-20 accent-moonlight @xl/bar:block"
								/>
							{/if}
							<button
								onclick={() => (subtitlesOpen = !subtitlesOpen)}
								aria-label={strings.subtitle}
								aria-pressed={subtitlesOpen}
								title={strings.withKey(strings.subtitle, strings.keys.subtitles)}
								class="icon-btn ml-auto {playState?.subtitle ? '' : 'text-haze'}"
							>
								<Icon name="captions" />
							</button>
							<button
								onclick={() => (chatOpen = !chatOpen)}
								aria-label={strings.chat}
								aria-pressed={chatOpen}
								title={strings.withKey(strings.chat, strings.keys.chat)}
								class="icon-btn portrait:hidden"
							>
								<Icon name="chat" />
							</button>
							<button
								onclick={toggleFullscreen}
								aria-label={full ? strings.exitFullscreen : strings.fullscreen}
								title={strings.withKey(full ? strings.exitFullscreen : strings.fullscreen, strings.keys.fullscreen)}
								class="icon-btn"
							>
								<Icon name={full ? 'shrink' : 'expand'} />
							</button>
						</div>
					</div>
				</div>
			</div>
		</div>

		{#if !panelOver}
			{@render subtitlePanel()}
		{/if}
	</div>

	{#if headingInside}
		<!-- Above the chat, so the room menu's panel drops over it. In the page's gutter: a phone's video
		cancels it, a bigger screen's doesn't. -->
		<div class="relative z-20 bg-midnight px-4 py-3 sm:px-0">
			{@render heading(room)}
		</div>
	{/if}

	{#if chatShown}
		<!-- Landscape: the panel takes the row's height. Portrait: the screen's rest under the video, in
		fullscreen of what's in view (above the keyboard, while it's up); it gives up more while the
		subtitle panel is open, never all: in fullscreen the video shrinks first. Absolute inside, so its
		messages never make the player taller. -->
		<aside
			class="relative z-10 border-line landscape:w-72 landscape:shrink-0 landscape:border-l lg:landscape:w-80 portrait:border-t portrait:flex-1 {subtitlesOpen || !full
				? 'portrait:min-h-56'
				: 'portrait:min-h-0'}"
		>
			<div class="absolute inset-0">
				{@render side()}
			</div>
		</aside>
	{/if}
</div>
