const byId = id => document.getElementById(id);
const fragment = new URLSearchParams(location.hash.slice(1));
const isDisplay = fragment.has('screen');
const player = { front: byId('front'), rear: byId('rear') };
const objectURLs = {};
let room = isDisplay ? { id: fragment.get('room'), token: fragment.get('screen') } : null;
let busy = false;
let pending = null;
let screenReport = null;
let applied = null;
let ready = { front: false, rear: false };

async function request(method, body) {
  const path = room ? `api/rooms/${encodeURIComponent(room.id)}` : 'api/rooms';
  const headers = {};
  if (room) headers.Authorization = `Bearer ${room.token}`;
  if (body) headers['Content-Type'] = 'application/json';
  const response = await fetch(path, { method, headers, body: body && JSON.stringify(body), signal: AbortSignal.timeout(5000) });
  if (!response.ok) {
    const error = new Error('请求未完成');
    error.status = response.status;
    throw error;
  }
  return response.json();
}

export function parseCommand(text) {
  const command = {};
  if (/上杆顶点|击球点|第.+杆|上一杆|前一杆|下一杆|往前|往后|逐帧/.test(text)) return command;
  if (/双画面|双角度|两个角度|两[边个]都|正面.*后方|后方.*正面/.test(text)) command.view = 'both';
  else if (/正面|正前方/.test(text)) command.view = 'front';
  else if (/后面|后方|背后/.test(text)) command.view = 'rear';
  if (/暂停|停下|停住|先停/.test(text)) command.action = 'pause';
  else if (/重播|再播|再放|重来|从头/.test(text)) command.action = 'restart';
  else if (/播放|放一遍|放给我|继续|慢放|调出/.test(text)) command.action = 'play';
  if (/四分之一|四倍慢/.test(text)) command.speed = 0.25;
  else if (/慢放|慢一?点|半速/.test(text)) command.speed = 0.5;
  else if (/正常速度|原速|正常播放/.test(text)) command.speed = 1;
  return command;
}

function say(message) {
  byId('reply').textContent = message;
  if (window.speechSynthesis && window.SpeechSynthesisUtterance) {
    window.speechSynthesis.cancel();
    const voice = new SpeechSynthesisUtterance(message);
    voice.lang = 'zh-CN';
    window.speechSynthesis.speak(voice);
  }
}

async function sendCommand(text) {
  if (!room || busy || pending) return;
  const command = parseCommand(text);
  if (!Object.keys(command).length) return say('这版可以切正面、后方、双画面，也可以慢放、暂停和重播。');
  busy = true;
  byId('reply').textContent = '等播放屏确认…';
  try {
    const { state } = await request('POST', command);
    const view = { front: '正面', rear: '后方', both: '双画面' }[state.view];
    let message = `已切到${view}。`;
    if (state.playing) {
      const speed = { 1: '正常速度', 0.5: '半速', 0.25: '四分之一速度' }[state.speed];
      message = `已用${speed}播放${view}。`;
    } else if (command.action === 'pause') message = '已暂停。';
    pending = { revision: state.revision, message, until: Date.now() + 6500 };
  } catch (error) {
    say(error.status === 409 ? '请打开播放屏，确认选好了需要的视频。' : '这次没发成功，请检查连接。');
  } finally {
    busy = false;
  }
}

async function applyState(state) {
  const restart = applied && state.restart !== applied.restart;
  const previous = applied?.view === 'rear' ? player.rear : player.front;
  const currentTime = restart ? 0 : previous.currentTime;
  const showFront = state.view !== 'rear';
  const showRear = state.view !== 'front';
  byId('frontPanel').hidden = !showFront;
  byId('rearPanel').hidden = !showRear;
  const playback = [];
  for (const [view, video] of Object.entries(player)) {
    const visible = view === 'front' ? showFront : showRear;
    if (ready[view] && (restart || (visible && applied?.view !== state.view))) {
      const target = Math.min(currentTime || 0, video.duration || 0);
      if (Math.abs(video.currentTime - target) > 0.07) video.currentTime = target;
    }
    video.playbackRate = state.speed;
    if (state.playing && ready[view] && visible) playback.push(video.play());
    else video.pause();
  }
  applied = state;
  const results = await Promise.allSettled(playback);
  const ok = results.every(result => result.status === 'fulfilled');
  screenReport = { revision: state.revision, ok };
  byId('screenStatus').textContent = ok ? '已连接。' : '浏览器拦截了自动播放。点一下视频，再试一次。';
  if (!ok) for (const video of Object.values(player)) video.controls = true;
}

async function poll() {
  if (room) {
    try {
      if (isDisplay) {
        const { state } = await request('POST', { ...ready, report: screenReport });
        if (state.revision !== applied?.revision) await applyState(state);
      } else {
        const { online, ready: media, report } = await request('GET');
        byId('connection').textContent = online
          ? `播放屏已连接。正面${media.front ? '已选' : '待选'}，后方${media.rear ? '已选' : '待选'}。`
          : '等待另一块屏幕打开链接。';
        if (pending && report?.revision === pending.revision) {
          say(report.ok ? pending.message : '播放屏收到了指令，请在播放屏上点一下视频。');
          pending = null;
        }
      }
    } catch (error) {
      byId(isDisplay ? 'screenStatus' : 'connection').textContent =
        error.status === 404 ? '这个试用房间已结束，请重新创建。' : '暂时连不上，正在重试。';
    }
    if (pending && pending.until < Date.now()) {
      pending = null;
      say('播放屏还没有确认，请看一下连接。');
    }
  }
  setTimeout(poll, 650);
}

if (isDisplay) {
  document.body.dataset.screen = '';
  byId('display').hidden = false;
  byId('subtitle').textContent = '电视或第二块屏幕上的回放页面';
  for (const [view, video] of Object.entries(player)) {
    byId(view + 'File').addEventListener('change', event => {
      ready[view] = false;
      if (objectURLs[view]) URL.revokeObjectURL(objectURLs[view]);
      const file = event.target.files[0];
      if (!file) { video.removeAttribute('src'); video.load(); return; }
      objectURLs[view] = URL.createObjectURL(file);
      video.src = objectURLs[view];
      video.load();
    });
    video.addEventListener('loadeddata', () => { ready[view] = true; });
    video.addEventListener('error', () => {
      ready[view] = false;
      byId('screenStatus').textContent = '这段视频的格式无法播放，请选一段 MP4。';
    });
  }
} else {
  byId('controller').hidden = false;
  byId('create').addEventListener('click', async () => {
    byId('create').disabled = true;
    try {
      const response = await request('POST', {});
      room = { id: response.id, token: response.controlToken };
      const link = new URL(location.href);
      link.hash = new URLSearchParams({ room: response.id, screen: response.displayToken });
      byId('screenLink').value = link.href;
      byId('links').hidden = byId('commands').hidden = false;
      byId('share').hidden = !navigator.share;
    } catch {
      byId('reply').textContent = '暂时无法创建房间，请重试。';
      byId('create').disabled = false;
    }
  });
  byId('copy').onclick = async () => {
    try {
      await navigator.clipboard.writeText(byId('screenLink').value);
      byId('reply').textContent = '链接已复制。';
    } catch { byId('screenLink').select(); }
  };
  byId('share').onclick = () => navigator.share({ url: byId('screenLink').value }).catch(() => {});
  for (const button of document.querySelectorAll('[data-command]')) {
    button.onclick = () => sendCommand(button.dataset.command);
  }
  byId('textForm').onsubmit = event => {
    event.preventDefault();
    sendCommand(byId('phrase').value);
  };
  byId('voice').onclick = () => {
    const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!Recognition) {
      byId('phrase').focus();
      byId('reply').textContent = '这个浏览器不能直接识别语音，可用键盘上的听写按钮。';
      return;
    }
    const speech = new Recognition();
    speech.lang = 'zh-CN';
    speech.onresult = event => sendCommand(event.results[0][0].transcript);
    speech.onerror = () => { byId('reply').textContent = '没收到语音，请再试一次。'; };
    speech.onend = () => { byId('voice').disabled = false; byId('voice').textContent = '说一句'; };
    try { speech.start(); byId('voice').disabled = true; byId('voice').textContent = '正在听'; }
    catch { speech.onend(); }
  };
}
poll();
