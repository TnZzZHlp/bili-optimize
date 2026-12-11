// ==UserScript==
// @name         B 站优化
// @namespace    bilibili-optimize
// @version      26.12.12.00.34
// @description  B 站优化：CDN 选路与卡顿切线、自定义向前缓冲、解除 30000 Kbps 测速上限
// @license      MIT
// @downloadURL  https://raw.githubusercontent.com/TnZzZHlp/bili-optimize/dist/bilibili-optimize.user.js
// @updateURL    https://raw.githubusercontent.com/TnZzZHlp/bili-optimize/dist/bilibili-optimize.user.js
// @match        *://www.bilibili.com/*
// @match        *://player.bilibili.com/*
// @sandbox      raw
// @grant        GM_getValue
// @grant        GM_registerMenuCommand
// @grant        GM_setValue
// @grant        GM_unregisterMenuCommand
// @grant        unsafeWindow
// @inject-into  page
// @run-at       document-start
// ==/UserScript==

(function() {
	"use strict";
	var _GM_getValue = (() => typeof GM_getValue != "undefined" ? GM_getValue : void 0)();
	var _GM_registerMenuCommand = (() => typeof GM_registerMenuCommand != "undefined" ? GM_registerMenuCommand : void 0)();
	var _GM_setValue = (() => typeof GM_setValue != "undefined" ? GM_setValue : void 0)();
	var _GM_unregisterMenuCommand = (() => typeof GM_unregisterMenuCommand != "undefined" ? GM_unregisterMenuCommand : void 0)();
	var _unsafeWindow = (() => typeof unsafeWindow != "undefined" ? unsafeWindow : void 0)();
	var page = typeof _unsafeWindow === "undefined" ? window : _unsafeWindow;
	var cdnPriority = [
		"bcache",
		"mirror",
		"upos",
		"other",
		"mcdn",
		null,
		"akamai"
	];
	var stallMs = 3e3;
	var minSpeedBytesPerSec = 131072;
	var hostPenaltyMs = 6e4;
	var debugKey = "bili-cdn-blacklist:debug";
	var bufferKey = "bili-cdn-priority:forward-buffer-minutes";
	var debugLevels = new Map([
		["off", 0],
		["info", 1],
		["verbose", 2]
	]);
	var debugLabels = {
		info: "常规",
		verbose: "详细",
		off: "关闭"
	};
	var nextDebugMode = {
		info: "verbose",
		verbose: "off",
		off: "info"
	};
	var state = {
		debugMode: "info",
		bufferMinutes: 0,
		bufferStatus: "播放器默认",
		recentCdn: null
	};
	function readStoredSetting(key) {
		try {
			if (typeof _GM_getValue === "function") {
				const value = _GM_getValue(key);
				if (value !== void 0 && value !== null) return String(value);
			}
		} catch {}
		try {
			return page.localStorage.getItem(key);
		} catch {
			return null;
		}
	}
	function loadSavedSettings() {
		const saved = readStoredSetting(debugKey);
		if (saved && debugLevels.has(saved)) state.debugMode = saved;
		const minutesRaw = readStoredSetting(bufferKey);
		if (minutesRaw !== null) {
			const minutes = Number(minutesRaw);
			if (minutes > 0 && Number.isFinite(minutes * 60)) state.bufferMinutes = minutes;
		}
	}
	function saveSetting(key, value) {
		let savedToGm = false;
		try {
			if (typeof _GM_setValue === "function") {
				_GM_setValue(key, value);
				savedToGm = true;
			}
		} catch {}
		if (!savedToGm) try {
			page.localStorage.setItem(key, value);
		} catch {}
	}
	var mediaGroups = new Map();
	var mediaTypes = new Map();
	var penalizedHosts = new Map();
	function penalizeHost(href) {
		const url = httpUrl(href);
		if (!url) return;
		penalizedHosts.set(url.host, Date.now() + hostPenaltyMs);
		if (penalizedHosts.size > 128) {
			const now = Date.now();
			for (const [host, until] of penalizedHosts) if (until <= now) penalizedHosts.delete(host);
		}
	}
	function isHostPenalized(href, now) {
		const url = httpUrl(href);
		if (!url) return false;
		const until = penalizedHosts.get(url.host);
		if (!until) return false;
		if (until <= now) {
			penalizedHosts.delete(url.host);
			return false;
		}
		return true;
	}
	function matchesHost(host, suffix) {
		return host === suffix || host.endsWith("." + suffix);
	}
	function httpUrl(value, base = page.location.href) {
		if (typeof value !== "string" && !(value instanceof URL)) return null;
		try {
			const url = new URL(value, base);
			return url.protocol === "https:" || url.protocol === "http:" ? url : null;
		} catch {
			return null;
		}
	}
	function cdnType(url, host) {
		const source = url.searchParams.get("os")?.toLowerCase();
		const bilivideo = matchesHost(host, "bilivideo.com") || matchesHost(host, "bilivideo.cn");
		if (matchesHost(host, "akamaized.net") || matchesHost(host, "akamaihd.net") || matchesHost(host, "akamai.net")) return "akamai";
		if (source === "mcdn" || /(?:^|[.-])mcdn(?:[.-]|$)/.test(host) || matchesHost(host, "edge.mountaintoys.cn")) return "mcdn";
		if (source === "bcache" || bilivideo && host.startsWith("cn-")) return "bcache";
		if (source === "pcdn" || matchesHost(host, "szbdyd.com") || /(?:^|[.-])pcdn(?:[.-]|$)/.test(host) || (/^\d+(?:\.\d+){3}$/.test(host) || host.startsWith("[")) && (Boolean(url.port) || url.pathname.startsWith("/v1/resource"))) return "other";
		if (bilivideo && /^upos-[^.]*-mirror/.test(host)) return "mirror";
		if (source === "upos" || bilivideo && host.startsWith("upos-")) return "upos";
		return null;
	}
	function logRoute(level, message, transport, href, details = {}) {
		if ((debugLevels.get(state.debugMode) ?? 0) < level) return;
		const url = httpUrl(href);
		console.info("[B站 CDN]", message, {
			transport,
			host: url?.host,
			type: url ? cdnType(url, url.hostname.replace(/\.$/, "")) ?? "未识别" : void 0,
			...details
		});
	}
	function recordCdn(href, transport, status, backup, pageUrl, onUpdated) {
		if (status < 200 || status >= 300 || pageUrl !== page.location.href) return;
		if (!backup && state.recentCdn?.pageUrl !== pageUrl) logRoute(1, "已收到分片响应", transport, href, { status });
		const url = new URL(href);
		state.recentCdn = {
			pageUrl,
			host: url.host,
			type: cdnType(url, url.hostname.replace(/\.$/, "")) ?? "未识别",
			transport,
			status,
			backup
		};
		onUpdated?.();
	}
	function mediaUrl(value) {
		const url = typeof value === "string" && /^(?:https?:)?\/\//i.test(value) ? httpUrl(value) : null;
		return url && !url.username && !url.password ? url : null;
	}
	function priority(url) {
		if (!url) return cdnPriority.length;
		return cdnPriority.indexOf(cdnType(url, url.hostname.replace(/\.$/, "")));
	}
	function storeMediaGroup(urls, mediaType) {
		const group = [...new Set(urls.map((url) => url.href))];
		for (const href of group) {
			mediaGroups.delete(href);
			mediaGroups.set(href, group);
			if (mediaType) {
				mediaTypes.delete(href);
				mediaTypes.set(href, mediaType);
			}
		}
		while (mediaGroups.size > 2048) {
			const oldest = mediaGroups.keys().next().value;
			if (oldest === void 0) break;
			mediaGroups.delete(oldest);
			mediaTypes.delete(oldest);
		}
	}
	function mediaCandidates(url) {
		const group = url && mediaGroups.get(url.href);
		if (!group) return null;
		const ordered = group[0] === url.href ? group : [url.href, ...group.filter((href) => href !== url.href)];
		if (!penalizedHosts.size) return ordered;
		const now = Date.now();
		const healthy = [];
		const penalized = [];
		for (const href of ordered) if (isHostPenalized(href, now)) penalized.push(href);
		else healthy.push(href);
		return healthy.length ? [...healthy, ...penalized] : ordered;
	}
	function getMediaType(href) {
		return mediaTypes.get(href);
	}
	function sortTrack(track, primaryKeys, backupKeys, registerMedia = false, mediaType = null) {
		if (!track || typeof track !== "object") return false;
		const record = track;
		const primaryFields = primaryKeys.filter((key) => typeof record[key] === "string" && Boolean(record[key]));
		if (!primaryFields.length) return false;
		const backupFields = backupKeys.filter((key) => Array.isArray(record[key]));
		const ranked = [...new Set([...primaryFields.map((key) => record[key]), ...backupFields.flatMap((key) => record[key])])].map((value) => ({
			value,
			url: mediaUrl(value)
		}));
		ranked.sort((left, right) => priority(left.url) - priority(right.url));
		if (registerMedia) storeMediaGroup(ranked.flatMap((entry) => entry.url ? [entry.url] : []), mediaType);
		if (ranked[0]?.url && state.debugMode === "verbose") logRoute(2, "播放地址已排序", registerMedia ? "DASH" : "durl", ranked[0].url.href, { backups: ranked.slice(1).flatMap((entry) => entry.url ? [entry.url.host] : []) });
		if (ranked.length < 2) return false;
		const [primary, ...backups] = ranked.map((entry) => entry.value);
		if (primaryFields.every((key) => record[key] === primary) && backupFields.every((key) => {
			const list = record[key];
			return list.length === backups.length && list.every((url, index) => url === backups[index]);
		})) return false;
		for (const key of primaryFields) record[key] = primary;
		for (const key of backupFields) record[key] = backups.slice();
		if (!backupFields.length) record[backupKeys[0]] = backups;
		return true;
	}
	function rewritePlayInfo(payload) {
		if (!payload || typeof payload !== "object") return false;
		const root = payload;
		if (typeof root.code === "number" && root.code !== 0) return false;
		const pending = [payload];
		const visited = new WeakSet();
		let changed = false;
		while (pending.length) {
			const info = pending.pop();
			if (!info || typeof info !== "object" || visited.has(info)) continue;
			visited.add(info);
			const obj = info;
			pending.push(obj.data, obj.result, obj.video_info, obj.videoInfo, obj.playurl);
			const dash = obj.dash;
			const dolby = dash?.dolby;
			const flac = dash?.flac;
			const trackGroups = [
				[dash?.video, "video"],
				[dash?.audio, "audio"],
				[dolby?.audio, "audio"],
				[flac?.audio, "audio"]
			];
			for (const [tracks, mediaType] of trackGroups) for (const track of Array.isArray(tracks) ? tracks : [tracks]) if (sortTrack(track, ["baseUrl", "base_url"], ["backupUrl", "backup_url"], true, mediaType)) changed = true;
			if (Array.isArray(obj.durl)) {
				for (const segment of obj.durl) if (sortTrack(segment, ["url"], ["backup_url", "backupUrl"])) changed = true;
			}
		}
		return changed;
	}
	function rewriteText(text) {
		const payload = JSON.parse(text);
		return rewritePlayInfo(payload) ? JSON.stringify(payload) : text;
	}
	function isPlayUrl(input) {
		const url = httpUrl(input instanceof page.Request ? input.url : input);
		return Boolean(url && matchesHost(url.hostname, "bilibili.com") && /^\/(?:x\/player\/(?:wbi\/)?playurl|(?:pgc|pugv)\/player\/web\/(?:v2\/)?playurl)\/?$/.test(url.pathname));
	}
	var patchedDash = new WeakSet();
	var throughputSamples = {
		video: [],
		audio: []
	};
	var throughputPageUrl = page.location.href;
	function resetThroughputIfNavigated() {
		if (throughputPageUrl !== page.location.href) {
			throughputPageUrl = page.location.href;
			throughputSamples.video.length = 0;
			throughputSamples.audio.length = 0;
		}
	}
	function recordThroughput(href, bytes, durationMs, pageUrl) {
		if (pageUrl !== page.location.href || !Number.isFinite(bytes) || bytes < 1e4) return;
		resetThroughputIfNavigated();
		const type = getMediaType(href);
		if (type !== "video" && type !== "audio") return;
		const ms = Math.max(1, durationMs);
		const kbps = Math.round(8 * bytes / ms);
		if (!Number.isFinite(kbps) || kbps <= 0) return;
		const list = throughputSamples[type];
		list.push(kbps);
		if (list.length > 5) list.shift();
	}
	function getUncappedThroughput(type) {
		resetThroughputIfNavigated();
		if (type !== "video" && type !== "audio") return null;
		const list = throughputSamples[type];
		if (!list.length) return null;
		return Math.round(list.reduce((sum, value) => sum + value, 0) / list.length);
	}
	function patchThroughput(dash) {
		if (!dash || patchedDash.has(dash) || typeof dash.getAverageThroughput !== "function") return;
		const nativeGetAverageThroughput = dash.getAverageThroughput;
		dash.getAverageThroughput = function getAverageThroughput(type) {
			const uncapped = getUncappedThroughput(type);
			if (uncapped !== null) return uncapped;
			return nativeGetAverageThroughput.call(this, type);
		};
		patchedDash.add(dash);
	}
	var bufferReaders = [
		"getStableBufferTime",
		"getBufferTimeAtTopQuality",
		"getBufferTimeAtTopQualityLongForm"
	];
	var minQuotaBufferSeconds = 20;
	var customBufferToKeepSeconds = 5;
	var bufferTimer;
	var bufferOwner;
	var failedBufferDash;
	var nativeBufferPolicies = new WeakMap();
	var dashQuotaTrackers = new WeakMap();
	var quotaListenerAttached = new WeakSet();
	function resetFailedBufferDash() {
		failedBufferDash = void 0;
	}
	function patchBufferPolicy(store) {
		const policy = store.kernelAtom;
		if (!policy || typeof policy.setBufferPolicy !== "function" || nativeBufferPolicies.has(policy)) return;
		const nativeSetBufferPolicy = policy.setBufferPolicy;
		nativeBufferPolicies.set(policy, nativeSetBufferPolicy);
		policy.setBufferPolicy = function patchedSetBufferPolicy() {
			if (state.bufferMinutes > 0) return;
			return nativeSetBufferPolicy.call(this);
		};
	}
	function handleQuotaExceeded(dash, criticalBufferLevel) {
		if (!state.bufferMinutes) return;
		const tracker = dashQuotaTrackers.get(dash);
		if (!tracker) return;
		const requested = Math.round(state.bufferMinutes * 60);
		let measuredCap;
		if (typeof criticalBufferLevel === "number" && Number.isFinite(criticalBufferLevel) && criticalBufferLevel > 0) measuredCap = Math.floor(criticalBufferLevel * .85);
		else {
			const ahead = getBufferedAhead();
			const baseline = tracker.cap ?? (ahead !== null && ahead > 0 ? ahead : requested);
			measuredCap = Math.floor(baseline * .75);
		}
		const nextCap = tracker.cap !== null ? Math.min(measuredCap, Math.floor(tracker.cap * .75), tracker.cap - 10) : Math.min(measuredCap, requested > minQuotaBufferSeconds ? requested - 10 : requested);
		tracker.cap = Math.max(minQuotaBufferSeconds, nextCap);
	}
	function ensureQuotaTracker(player) {
		let tracker = dashQuotaTrackers.get(player.dash);
		if (!tracker) {
			tracker = {
				cap: null,
				handledEvents: 0,
				lastStoreQuota: player.store.state?.mseQuotaExceeded ?? 0
			};
			dashQuotaTrackers.set(player.dash, tracker);
		}
		if (!quotaListenerAttached.has(player.dash) && typeof player.dash.on === "function") {
			quotaListenerAttached.add(player.dash);
			const dash = player.dash;
			dash.on?.("quotaExceeded", (payload) => {
				const activeTracker = dashQuotaTrackers.get(dash);
				if (!activeTracker) return;
				activeTracker.handledEvents += 1;
				handleQuotaExceeded(dash, payload?.criticalBufferLevel);
				if (state.bufferMinutes > 0) syncBuffer();
			});
		}
		return tracker;
	}
	function getBufferPlayer() {
		const api = page.player;
		const core = api?.__core?.();
		const dash = core?.getCorePlayer?.();
		if (dash) patchThroughput(dash);
		const roots = page.nano?.valueOf?.();
		const store = (Array.isArray(roots) ? roots.find((candidate) => candidate?.api === api) : null)?.kernelStore;
		if (!dash || !core?.video || store?.dashKernel !== core || dash.isDynamic?.() !== false || typeof core.setStableBufferTime !== "function" || !bufferReaders.every((method) => typeof dash[method] === "function") || typeof store.kernelAtom?.getDynamicBuffer !== "function" || typeof store.kernelAtom?.setBufferPolicy !== "function" || !Number.isInteger(store.state?.mseQuotaExceeded) || (store.state?.mseQuotaExceeded ?? -1) < 0) return null;
		return {
			core,
			dash,
			store,
			video: core.video
		};
	}
	function bufferTargetMatches(dash, target) {
		if (target === void 0 || !Number.isFinite(target)) return false;
		return bufferReaders.every((method) => {
			const reader = dash[method];
			return typeof reader === "function" && Math.abs(reader.call(dash) - target) < .01;
		});
	}
	function restoreNativeBuffer(player) {
		if (!player) return false;
		const policy = player.store.kernelAtom;
		const settings = policy?.getDynamicBuffer?.();
		if (!Array.isArray(settings) || !Number.isFinite(settings[0]) || settings[0] <= 0) return false;
		const nativePolicy = policy ? nativeBufferPolicies.get(policy) ?? policy.setBufferPolicy : void 0;
		if ((player.store.state?.mseQuotaExceeded ?? 0) === 0) player.core.setStableBufferTime?.(settings[0]);
		nativePolicy?.call(policy);
		return true;
	}
	function syncBuffer() {
		let player = null;
		try {
			player = getBufferPlayer();
			if (player) {
				patchBufferPolicy(player.store);
				ensureQuotaTracker(player);
			}
			if (!state.bufferMinutes && !bufferOwner) {
				state.bufferStatus = "播放器默认";
				return;
			}
			if (player && bufferOwner?.dash !== player.dash) bufferOwner = void 0;
			if (!state.bufferMinutes) {
				if (player && bufferTargetMatches(player.dash, bufferOwner?.seconds)) state.bufferStatus = restoreNativeBuffer(player) ? "播放器默认" : "请刷新以恢复播放器默认";
				else state.bufferStatus = player ? "播放器默认" : "请刷新以恢复播放器默认";
				bufferOwner = void 0;
				return;
			}
			state.bufferStatus = "等待兼容的 DASH 播放器";
			if (!player) return;
			if (player.dash === failedBufferDash) {
				state.bufferStatus = "当前播放器未能应用目标";
				return;
			}
			if (player.video.seeking || player.video.readyState < 1) {
				state.bufferStatus = "等待视频就绪";
				return;
			}
			const tracker = ensureQuotaTracker(player);
			const currentStoreQuota = player.store.state?.mseQuotaExceeded ?? 0;
			const quotaDelta = currentStoreQuota - tracker.lastStoreQuota;
			if (quotaDelta > 0) {
				const unhandled = quotaDelta - tracker.handledEvents;
				tracker.lastStoreQuota = currentStoreQuota;
				tracker.handledEvents = Math.max(0, tracker.handledEvents - quotaDelta);
				if (unhandled > 0) handleQuotaExceeded(player.dash);
			}
			const requestedSeconds = Math.round(state.bufferMinutes * 60);
			const effectiveTarget = tracker.cap !== null ? Math.min(requestedSeconds, tracker.cap) : requestedSeconds;
			if (!bufferTargetMatches(player.dash, effectiveTarget)) {
				player.dash.setBufferToKeep?.(customBufferToKeepSeconds);
				player.core.setStableBufferTime?.(effectiveTarget);
				if (!bufferTargetMatches(player.dash, effectiveTarget)) throw new Error("Buffer target was not applied");
				bufferOwner = {
					dash: player.dash,
					seconds: effectiveTarget
				};
			}
			state.bufferStatus = effectiveTarget < requestedSeconds ? `受浏览器配额限制，已自适应为 ${effectiveTarget} 秒` : "目标已应用";
		} catch {
			if (player && state.bufferMinutes) {
				failedBufferDash = player.dash;
				try {
					restoreNativeBuffer(player);
				} catch {}
				bufferOwner = void 0;
			}
			state.bufferStatus = state.bufferMinutes ? "当前播放器未能应用目标" : "请刷新以恢复播放器默认";
		}
	}
	function startBufferTimer() {
		clearInterval(bufferTimer);
		syncBuffer();
		bufferTimer = setInterval(syncBuffer, 1500);
	}
	function getBufferedAhead() {
		const video = page.document?.querySelector("video.bpx-player-video-element, .bpx-player-video-wrap video") ?? page.document?.querySelector("video");
		const ranges = video?.buffered;
		if (!ranges || !video) return null;
		for (let i = 0; i < ranges.length; i++) if (ranges.start(i) <= video.currentTime && video.currentTime <= ranges.end(i)) return ranges.end(i) - video.currentTime;
		return 0;
	}
	var menuCommands = new Map();
	function setMenuCommand(id, caption, callback) {
		if (typeof _GM_registerMenuCommand !== "function") return;
		const previous = menuCommands.get(id);
		if (previous?.caption === caption) return;
		try {
			if (previous && previous.token !== id && typeof _GM_unregisterMenuCommand === "function") _GM_unregisterMenuCommand(previous.token);
			const token = _GM_registerMenuCommand(caption, callback, { id });
			menuCommands.set(id, {
				caption,
				token: token ?? caption
			});
		} catch {}
	}
	function showStatus() {
		const cdn = state.recentCdn?.pageUrl === page.location.href ? state.recentCdn : null;
		const lines = ["日志：" + debugLabels[state.debugMode]];
		if (cdn) lines.push("最近 CDN：" + cdn.host, "类型：" + cdn.type, "请求：" + cdn.transport + " · HTTP " + cdn.status, "备用线路：" + (cdn.backup ? "是" : "否"));
		else lines.push("当前页面尚未记录 DASH 分片响应");
		const videoKbps = getUncappedThroughput("video");
		const audioKbps = getUncappedThroughput("audio");
		lines.push("实测视频速度：" + (videoKbps === null ? "等待分片" : `${videoKbps} Kbps (${(videoKbps / 8e3).toFixed(2)} MB/s)`), "实测音频速度：" + (audioKbps === null ? "等待分片" : `${audioKbps} Kbps`));
		const ahead = getBufferedAhead();
		lines.push("向前缓冲目标：" + (state.bufferMinutes ? state.bufferMinutes + " 分钟" : "播放器默认"), "状态：" + state.bufferStatus, "实际连续缓冲：" + (ahead === null ? "等待视频" : ahead.toFixed(1) + " 秒"));
		page.alert(lines.join("\n"));
	}
	function configureBuffer() {
		const input = page.prompt("向前缓冲目标（分钟，可填小数）。输入 0 恢复播放器默认。", String(state.bufferMinutes));
		if (input === null || !input.trim()) return;
		const minutes = Number(input);
		if (minutes < 0 || !Number.isFinite(minutes * 60) || minutes > 0 && minutes * 60 < 1) {
			page.alert("请输入至少 1 秒对应的分钟数，或输入 0 恢复默认。");
			return;
		}
		state.bufferMinutes = minutes;
		resetFailedBufferDash();
		saveSetting(bufferKey, String(minutes));
		startBufferTimer();
		refreshMenu();
	}
	function setDebugMode(mode) {
		if (mode === void 0) return state.debugMode;
		if (!debugLevels.has(mode)) throw new TypeError("日志级别可选 off、info 或 verbose");
		state.debugMode = mode;
		saveSetting(debugKey, mode);
		refreshMenu();
		return mode;
	}
	function refreshMenu() {
		const cdn = state.recentCdn?.pageUrl === page.location.href ? state.recentCdn : null;
		setMenuCommand("bili-cdn-status", cdn ? "最近 CDN：" + cdn.host : "最近 CDN：等待分片响应", showStatus);
		const next = nextDebugMode[state.debugMode];
		setMenuCommand("bili-cdn-logging", "日志：" + debugLabels[state.debugMode] + " → " + debugLabels[next], () => setDebugMode(nextDebugMode[state.debugMode]));
		setMenuCommand("bili-cdn-buffer", "向前缓冲：" + (state.bufferMinutes ? state.bufferMinutes + " 分钟" : "播放器默认"), configureBuffer);
	}
	function combineAbortSignals(parentSignal, childSignal) {
		if (typeof AbortSignal.any === "function") return {
			signal: AbortSignal.any([parentSignal, childSignal]),
			cleanup() {}
		};
		const combined = new AbortController();
		const abort = () => combined.abort();
		if (parentSignal.aborted || childSignal.aborted) {
			combined.abort();
			return {
				signal: combined.signal,
				cleanup() {}
			};
		}
		parentSignal.addEventListener("abort", abort, { once: true });
		childSignal.addEventListener("abort", abort, { once: true });
		return {
			signal: combined.signal,
			cleanup() {
				parentSignal.removeEventListener("abort", abort);
				childSignal.removeEventListener("abort", abort);
			}
		};
	}
	function copyResponse(original, body, headers = original.headers) {
		const replacement = new page.Response(body, {
			headers,
			status: original.status,
			statusText: original.statusText
		});
		function preserveMetadata(response) {
			Object.defineProperties(response, {
				url: { value: original.url },
				type: { value: original.type },
				redirected: { value: original.redirected },
				clone: { value() {
					return preserveMetadata(page.Response.prototype.clone.call(this));
				} }
			});
			return response;
		}
		return preserveMetadata(replacement);
	}
	function replacementResponse(original, text) {
		const headers = new page.Headers(original.headers);
		for (const name of [
			"content-length",
			"content-encoding",
			"etag",
			"digest",
			"content-digest",
			"content-md5"
		]) headers.delete(name);
		return copyResponse(original, text, headers);
	}
	function isSmallRange(response) {
		const range = /^bytes (\d+)-(\d+)\/(?:\d+|\*)$/i.exec(response.headers.get("content-range") || "");
		const length = range ? Number(range[2]) - Number(range[1]) + 1 : Number(response.headers.get("content-length"));
		return response.status === 206 && length > 0 && length <= 16777216;
	}
	function isSlowTransfer(bytes, elapsedMs) {
		if (elapsedMs < 3e3) return false;
		return bytes / (elapsedMs / 1e3) < minSpeedBytesPerSec;
	}
	function installNetworkInterceptors(onMenuRefresh) {
		const playInfoProperty = Object.getOwnPropertyDescriptor(page, "__playinfo__");
		if (!playInfoProperty || playInfoProperty.configurable && playInfoProperty.writable) {
			let playInfo = playInfoProperty?.value;
			const update = (value) => {
				try {
					rewritePlayInfo(value);
				} catch {}
				playInfo = value;
			};
			update(playInfo);
			Object.defineProperty(page, "__playinfo__", {
				configurable: true,
				enumerable: true,
				get: () => playInfo,
				set: update
			});
		}
		const nativeFetch = page.fetch;
		async function fetchMedia(receiver, request, candidates) {
			const pageUrl = page.location.href;
			onMenuRefresh();
			for (let index = 0; index < candidates.length; index++) {
				const href = candidates[index];
				const attempt = href === request.url ? request : new page.Request(href, request);
				if (request.signal.aborted) return Reflect.apply(nativeFetch, receiver, [attempt]);
				const attemptStartedAt = performance.now();
				const usingBackup = href !== request.url;
				if (usingBackup) logRoute(1, "尝试下一条线路", "Fetch", href, { attempt: index + 1 });
				else logRoute(2, "发起分片请求", "Fetch", href);
				if (index === candidates.length - 1) try {
					const response = await Reflect.apply(nativeFetch, receiver, [attempt]);
					recordCdn(response.url || href, "Fetch", response.status, usingBackup, pageUrl, onMenuRefresh);
					const contentLen = Number(response.headers.get("content-length"));
					if (response.ok && contentLen >= 1e4) recordThroughput(candidates[0], contentLen, performance.now() - attemptStartedAt, pageUrl);
					if (!response.ok && response.type !== "opaque") logRoute(1, "无更多候选线路", "Fetch", href, { status: response.status });
					else if (usingBackup) logRoute(1, "备用线路已响应", "Fetch", href, { status: response.status });
					return response;
				} catch (error) {
					if (!request.signal.aborted) logRoute(1, "无更多候选线路", "Fetch", href, { reason: "网络错误" });
					throw error;
				}
				const watchdog = new AbortController();
				let abortReason = null;
				let timer;
				function resetTimer() {
					clearTimeout(timer);
					timer = setTimeout(() => {
						abortReason = "stall";
						watchdog.abort();
					}, stallMs);
				}
				const { signal, cleanup } = combineAbortSignals(request.signal, watchdog.signal);
				try {
					resetTimer();
					const response = await Reflect.apply(nativeFetch, receiver, [attempt, { signal }]);
					if (!response.ok && response.type !== "opaque") {
						if (response.body) response.body.cancel().catch(() => {});
						penalizeHost(href);
						logRoute(1, "当前线路返回错误", "Fetch", href, { status: response.status });
						continue;
					}
					if (!response.body || !isSmallRange(response)) {
						recordCdn(response.url || href, "Fetch", response.status, usingBackup, pageUrl, onMenuRefresh);
						if (usingBackup) logRoute(1, "备用线路已响应", "Fetch", href, { status: response.status });
						return response;
					}
					const reader = response.body.getReader();
					const chunks = [];
					let totalBytes = 0;
					resetTimer();
					while (true) {
						const { value, done } = await reader.read();
						if (done) break;
						chunks.push(value);
						totalBytes += value.byteLength;
						if (isSlowTransfer(totalBytes, performance.now() - attemptStartedAt)) {
							abortReason = "slow";
							reader.cancel().catch(() => {});
							watchdog.abort();
							throw new DOMException("Slow transfer", "AbortError");
						}
						resetTimer();
					}
					const result = copyResponse(response, new Blob(chunks));
					recordThroughput(candidates[0], totalBytes, performance.now() - attemptStartedAt, pageUrl);
					recordCdn(response.url || href, "Fetch", response.status, usingBackup, pageUrl, onMenuRefresh);
					if (usingBackup) logRoute(1, "备用线路已完成分片", "Fetch", href, { status: response.status });
					return result;
				} catch (error) {
					if (request.signal.aborted) throw error;
					penalizeHost(href);
					logRoute(1, "当前线路请求失败", "Fetch", href, { reason: abortReason === "slow" ? "分片下载过慢" : watchdog.signal.aborted ? "分片请求无进展" : "网络或分片读取错误" });
				} finally {
					clearTimeout(timer);
					cleanup();
				}
			}
			throw new Error("No CDN candidates available");
		}
		page.fetch = function fetch(input, init) {
			const candidates = mediaCandidates(httpUrl(input instanceof page.Request ? input.url : input));
			if (candidates) try {
				const request = new page.Request(input, init);
				if (request.method === "GET" && !request.headers.has("authorization") && request.credentials !== "include") return fetchMedia(this, request, candidates);
			} catch {}
			const pending = Reflect.apply(nativeFetch, this, init === void 0 ? [input] : [input, init]);
			if (!isPlayUrl(input)) return pending;
			return pending.then(async (response) => {
				if (!response.ok || !response.body || response.url && !isPlayUrl(response.url)) return response;
				try {
					const original = await response.clone().text();
					const rewritten = rewriteText(original);
					if (rewritten !== original) {
						const replacement = replacementResponse(response, rewritten);
						response.body.cancel().catch(() => {});
						return replacement;
					}
				} catch {}
				return response;
			});
		};
		const xhrPrototype = page.XMLHttpRequest.prototype;
		const nativeOpen = xhrPrototype.open;
		const nativeSend = xhrPrototype.send;
		const nativeSetHeader = xhrPrototype.setRequestHeader;
		const playRequests = new WeakMap();
		xhrPrototype.open = function open(method, url, async, username, password) {
			const previous = playRequests.get(this);
			const media = typeof method === "string" && method.toUpperCase() === "GET" && (async === void 0 || async) && username == null && password == null ? httpUrl(url) : null;
			const request = {
				isPlayUrl: isPlayUrl(url),
				media,
				headers: []
			};
			playRequests.set(this, request);
			try {
				const openArgs = [method, url];
				if (async !== void 0) openArgs.push(async);
				if (username !== void 0) openArgs.push(username);
				if (password !== void 0) openArgs.push(password);
				Reflect.apply(nativeOpen, this, openArgs);
				previous?.stop?.();
			} catch (error) {
				if (previous) playRequests.set(this, previous);
				else playRequests.delete(this);
				throw error;
			}
		};
		xhrPrototype.setRequestHeader = function setRequestHeader(name, value) {
			Reflect.apply(nativeSetHeader, this, [name, value]);
			const request = playRequests.get(this);
			if (request?.media && typeof name === "string" && typeof value === "string") request.headers.push([name, value]);
		};
		function sendMediaXhr(xhr, request, candidates, args) {
			let index = 0;
			let timer;
			let reopening = false;
			const responseType = xhr.responseType;
			const pageUrl = page.location.href;
			let attemptStartedAt = performance.now();
			onMenuRefresh();
			function reopen() {
				reopening = true;
				try {
					nativeOpen.call(xhr, "GET", candidates[index], true);
					xhr.responseType = responseType;
					for (const header of request.headers) nativeSetHeader.apply(xhr, header);
				} finally {
					reopening = false;
				}
			}
			function switchToNext(reason, details = {}) {
				if (index >= candidates.length - 1) return false;
				clearTimeout(timer);
				const failedHref = candidates[index];
				penalizeHost(failedHref);
				logRoute(1, "当前线路请求失败", "XHR", failedHref, {
					reason,
					...details
				});
				index++;
				attemptStartedAt = performance.now();
				try {
					reopen();
					logRoute(1, "尝试下一条线路", "XHR", candidates[index], { attempt: index + 1 });
					resetTimer();
					Reflect.apply(nativeSend, xhr, args);
					return true;
				} catch {
					logRoute(1, "备用线路启动失败", "XHR", candidates[index]);
					stop();
					xhr.abort();
					return false;
				}
			}
			function resetTimer() {
				clearTimeout(timer);
				if (index < candidates.length - 1) timer = setTimeout(() => {
					if (xhr.readyState === page.XMLHttpRequest.DONE) return;
					switchToNext("分片请求无进展");
				}, stallMs);
			}
			function onProgress(event) {
				if (reopening) {
					event.stopImmediatePropagation();
					return;
				}
				const loaded = event.loaded;
				if (index < candidates.length - 1 && typeof loaded === "number" && isSlowTransfer(loaded, performance.now() - attemptStartedAt)) {
					event.stopImmediatePropagation();
					switchToNext("分片下载过慢");
					return;
				}
				resetTimer();
			}
			function onReadyState(event) {
				if (reopening) {
					event.stopImmediatePropagation();
					return;
				}
				if (xhr.readyState === page.XMLHttpRequest.HEADERS_RECEIVED) resetTimer();
				else if (xhr.readyState === page.XMLHttpRequest.DONE) {
					clearTimeout(timer);
					if (xhr.status >= 400 && index < candidates.length - 1) {
						event.stopImmediatePropagation();
						switchToNext("HTTP 响应错误", { status: xhr.status });
					}
				}
			}
			function onFailure(event) {
				if (reopening) {
					event.stopImmediatePropagation();
					return;
				}
				const reason = event.type === "timeout" ? "XHR 请求超时" : "网络错误";
				if (index < candidates.length - 1) {
					event.stopImmediatePropagation();
					switchToNext(reason);
					return;
				}
				penalizeHost(candidates[index]);
				logRoute(1, "无更多候选线路", "XHR", candidates[index], { reason });
			}
			function onAbort(event) {
				if (reopening) event.stopImmediatePropagation();
			}
			function onLoad(event) {
				if (reopening) {
					event.stopImmediatePropagation();
					return;
				}
				const href = candidates[index];
				if (xhr.status >= 400 && index < candidates.length - 1) {
					event.stopImmediatePropagation();
					switchToNext("HTTP 响应错误", { status: xhr.status });
					return;
				}
				recordCdn(xhr.responseURL || href, "XHR", xhr.status, href !== request.media?.href, pageUrl, onMenuRefresh);
				if (xhr.status >= 200 && xhr.status < 300) {
					const bytes = xhr.response instanceof ArrayBuffer ? xhr.response.byteLength : xhr.response instanceof Blob ? xhr.response.size : 0;
					if (bytes >= 1e4) recordThroughput(candidates[0], bytes, performance.now() - attemptStartedAt, pageUrl);
				}
				if (xhr.status >= 400) {
					penalizeHost(href);
					logRoute(1, "无更多候选线路", "XHR", href, { status: xhr.status });
				} else if (xhr.status >= 200 && xhr.status < 300 && href !== request.media?.href) logRoute(1, "备用线路已完成分片", "XHR", href, { status: xhr.status });
			}
			function onLoadEnd(event) {
				if (reopening) {
					event.stopImmediatePropagation();
					return;
				}
				stop();
			}
			function stop() {
				clearTimeout(timer);
				xhr.removeEventListener("readystatechange", onReadyState, true);
				xhr.removeEventListener("progress", onProgress, true);
				xhr.removeEventListener("error", onFailure, true);
				xhr.removeEventListener("timeout", onFailure, true);
				xhr.removeEventListener("abort", onAbort, true);
				xhr.removeEventListener("load", onLoad, true);
				xhr.removeEventListener("loadend", onLoadEnd, true);
				request.stop = void 0;
			}
			request.stop = stop;
			xhr.addEventListener("readystatechange", onReadyState, true);
			xhr.addEventListener("progress", onProgress, true);
			xhr.addEventListener("error", onFailure, true);
			xhr.addEventListener("timeout", onFailure, true);
			xhr.addEventListener("abort", onAbort, true);
			xhr.addEventListener("load", onLoad, true);
			xhr.addEventListener("loadend", onLoadEnd, true);
			try {
				if (candidates[0] !== request.media?.href) {
					reopen();
					logRoute(1, "跳过近期卡顿线路", "XHR", candidates[0]);
				} else logRoute(2, "发起分片请求", "XHR", candidates[0]);
				resetTimer();
				Reflect.apply(nativeSend, xhr, args);
			} catch (error) {
				stop();
				throw error;
			}
		}
		xhrPrototype.send = function send(body) {
			const request = playRequests.get(this);
			const candidates = mediaCandidates(request?.media ?? null);
			if (request && candidates && !request.stop && !this.withCredentials && this.readyState === page.XMLHttpRequest.OPENED && !request.headers.some(([name]) => name.toLowerCase() === "authorization") && (this.responseType === "arraybuffer" || this.responseType === "blob")) {
				sendMediaXhr(this, request, candidates, body === void 0 ? [] : [body]);
				return;
			}
			Reflect.apply(nativeSend, this, body === void 0 ? [] : [body]);
		};
		function readXhr(xhr, field, value) {
			const request = playRequests.get(xhr);
			if (!request?.isPlayUrl || xhr.readyState !== page.XMLHttpRequest.DONE || xhr.status < 200 || xhr.status >= 300 || xhr.responseURL && !isPlayUrl(xhr.responseURL)) return value;
			const type = xhr.responseType;
			if (field === "response" && type === "json") {
				if (request.json !== value) {
					request.json = value;
					try {
						rewritePlayInfo(value);
					} catch {}
				}
				return value;
			}
			if ((type === "" || type === "text") && typeof value === "string" && value) {
				if (request.originalText !== value) {
					request.originalText = value;
					request.rewrittenText = value;
					try {
						request.rewrittenText = rewriteText(value);
					} catch {}
				}
				return request.rewrittenText;
			}
			return value;
		}
		for (const field of ["response", "responseText"]) {
			const descriptor = Object.getOwnPropertyDescriptor(xhrPrototype, field);
			if (!descriptor?.get) continue;
			Object.defineProperty(xhrPrototype, field, {
				...descriptor,
				get() {
					return readXhr(this, field, descriptor.get.call(this));
				}
			});
		}
	}
	loadSavedSettings();
	page.biliCdnDebug = setDebugMode;
	installNetworkInterceptors(refreshMenu);
	refreshMenu();
	startBufferTimer();
	page.navigation?.addEventListener("currententrychange", refreshMenu);
	page.addEventListener?.("popstate", refreshMenu);
})();
