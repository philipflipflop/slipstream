// Run with the dev server on 127.0.0.1:4175 and CHROME_PATH pointing to Chromium.
// A disposable headless browser exercises the actual materials, cameras and replay UI.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, writeFile, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const browser = process.env.CHROME_PATH;
if (!browser) throw Error('Set CHROME_PATH to a Chromium executable.');
const origin = process.env.SIM_ORIGIN ?? 'http://127.0.0.1:4175';
const uhd = process.argv.includes('--uhd');
const desktop = uhd || process.argv.includes('--desktop');
const motion = process.argv.includes('--motion');
const nativeGpu = desktop || motion || process.argv.includes('--native-gpu');
const profile = await mkdtemp(path.join(tmpdir(), 'slipstream-weather-'));
const proc = spawn(browser, ['--headless', '--remote-debugging-port=0', '--remote-debugging-address=127.0.0.1',
  '--user-data-dir=' + profile, '--window-size=880,540', ...(nativeGpu ? [] : ['--use-angle=swiftshader', '--enable-unsafe-swiftshader']),
  '--disable-background-networking', '--no-first-run', 'about:blank'], { windowsHide: true, stdio: ['ignore','ignore','pipe'] });
let diagnostics = '';
proc.stderr.on('data', data => { diagnostics = (diagnostics + data).slice(-3000); });
let ws;
let active = false;
const errors = [];
try {
  let port;
  for (let i = 0; i < 200 && !port; i++) {
    if (proc.exitCode !== null) throw Error('Chromium exited during launch (' + proc.exitCode + ')');
    port = (await readFile(path.join(profile, 'DevToolsActivePort'), 'utf8').catch(() => '')).split('\n')[0];
    if (!port) await delay(100);
  }
  const tabs = await (await fetch('http://127.0.0.1:' + port + '/json/list')).json();
  ws = new WebSocket(tabs.find(t => t.type === 'page').webSocketDebuggerUrl);
  await new Promise((ok, fail) => { ws.onopen = ok; ws.onerror = fail; });
  const pending = new Map();
  ws.onclose = () => {
    for (const job of pending.values()) job.reject(Error('Browser disconnected. ' + diagnostics));
    pending.clear();
  };
  let id = 0;
  ws.onmessage = ({ data }) => {
    const msg = JSON.parse(data);
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(Error(msg.error.message)); else resolve(msg.result);
    } else if (active && msg.method === 'Runtime.exceptionThrown') {
      errors.push(msg.params.exceptionDetails.exception?.description ?? msg.params.exceptionDetails.text);
    } else if (active && msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
      errors.push(msg.params.args.map(x => x.value ?? x.description).join(' ').slice(0, 1200));
    }
  };
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    pending.set(++id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
  async function evaluate(expression) {
    const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result.value;
  }
  await send('Runtime.enable');
  await send('Page.enable');
  await mkdir('.test-build/weather', { recursive: true });
  const capture = async name => {
    const img = await send('Page.captureScreenshot', { format: 'png' });
    await writeFile('.test-build/weather/' + name + '.png', Buffer.from(img.data, 'base64'));
  };
  if (desktop) await send('Emulation.setDeviceMetricsOverride', { width:uhd ? 3840 : 1920, height:uhd ? 2160 : 1080, deviceScaleFactor:1, mobile:false });
  if (motion) {
    await send('Emulation.setDeviceMetricsOverride', { width:874,height:402,deviceScaleFactor:3,mobile:true });
    await send('Emulation.setTouchEmulationEnabled', {enabled:true,maxTouchPoints:5});
  }
  let clearReference;
  const quality = process.argv.find(arg=>arg.startsWith('--quality='))?.split('=')[1] ?? 'medium';
  assert.ok(['low','medium','high'].includes(quality));
  for (const args of (desktop || motion) ? ['clear','fair','rain','overcast','broken','fog'].map(wx => [wx,quality,'cockpit']) : [
    ['fog', 'medium', 'cockpit'], ['fog', 'low', 'chase'], ['fair', 'medium', 'chase'],
    ['broken', 'low', 'chase'], ['rain', 'medium', 'cockpit'], ['overcast', 'low', 'cockpit'], ['clear', 'low', 'chase'],
  ]) {
    const [wx, q, cam] = args;
    if (process.env.TEST_WEATHER && wx !== process.env.TEST_WEATHER) continue;
    const timeOfDay = wx === 'fog' ? 'dawn' : 'day';
    active = true;
    const flight = motion ? '&ff=50&ap=1&alt=' + (wx==='fog' ? 460 : 3600) : '&mode=approach';
    await send('Page.navigate', { url: origin + '/?autofly=1' + flight + '&ac=skylark&tod=' + timeOfDay + '&world=archipelago&seed=1&wind=035,3&wx=' + wx + '&q=' + q + '&cam=' + cam + (q === 'low' ? '&touch=1' : '') });
    const deadline = Date.now() + 90000;
    let ready;
    while (!ready && Date.now() < deadline) {
      if (errors.length) throw Error(errors.join('\n'));
      ready = await evaluate("window.__sim?.state === 'flying' && document.title.includes('gnd=')").catch(() => false);
      if (!ready) await delay(200);
    }
    assert.ok(ready, 'Game reached Final Approach in ' + wx);
    if (motion) {
      const flightPerf = await evaluate(`(async () => {
        const r=window.__sim.renderer, tick=()=>new Promise(resolve=>requestAnimationFrame(resolve));
        for(let i=0;i<60;i++) await tick();
        const start=await tick();
        let last=start;
        const intervals=[];
        for(let i=0;i<120;i++) {const t=await tick(); intervals.push(t-last); last=t;}
        intervals.sort((a,b)=>a-b);
        r.setAnimationLoop(null);
        return {fps:Math.round(120000/(last-start)), p95:Math.round(intervals[113]), width:r.domElement.width};
      })()`);
      const series = await evaluate(`(async () => {
        const T = await import('/node_modules/.vite/deps/three.js');
        const g = window.__sim, r = g.renderer, gl = r.getContext(), cam = g.flightCam.camera;
        r.setPixelRatio(g.save.quality==='low' ? 1 : 2);
        const w = gl.drawingBufferWidth, h = gl.drawingBufferHeight;
        const scene = new T.Scene(), sky = g.sky.dome.clone();
        const sea = new T.Mesh(new T.PlaneGeometry(300000,300000),
          new T.MeshBasicMaterial({color:0x264354,toneMapped:false}));
        sea.rotation.x = -Math.PI/2; scene.add(sky,sea); g.deck.watch(scene);
        const wx = g.wx.id;
        const poses = wx==='fog' ? [[460,-0.075],[170,-0.03]] :
          wx==='rain' ? [[3600,-0.17],[430,0.035]] :
          wx==='fair' ? [[1450,-0.045],[2450,-0.16]] : [[2400,-0.14]];
        const results = [];
        for (const [y,pitch] of poses) {
          cam.position.set(-700,y,2800);
          cam.lookAt(-180,y+pitch*3000,-200);
          const poseQ = cam.quaternion.clone();
          g.sky.setAir(y<700 && wx!=='fog' ? 1 : 0); g.sky.update(cam.position); sky.position.copy(cam.position);
          g.deck.setTime(0,0,0);
          const render = () => {g.deck.update(cam,7000,32000); g.deck.prepare(r,cam); r.render(scene,cam);};
          const read = () => {
            render(); const a=new Uint8Array(4*w*h); gl.readPixels(0,0,w,h,gl.RGBA,gl.UNSIGNED_BYTE,a); return a;
          };
          cam.clearViewOffset();
          const reference=read(), histogram=new Uint32Array(256);
          // Bank around the optical axis, then register the image back to
          // the initial film plane. This also crosses cube-face boundaries.
          const angle=0.28, cs=Math.cos(angle), sn=Math.sin(angle);
          cam.quaternion.copy(poseQ); cam.rotateZ(angle);
          const roll=read(), rollErrors=new Uint32Array(256);
          let nr=0;
          for(let j=4;j<h-4;j+=3) for(let i=4;i<w-4;i+=3) {
            const x=i+0.5-w/2, y=j+0.5-h/2;
            const u=cs*x-sn*y+w/2-0.5, v=sn*x+cs*y+h/2-0.5;
            if(u<2 || u>w-3 || v<2 || v>h-3) continue;
            const ix=Math.floor(u), iy=Math.floor(v), tx=u-ix, ty=v-iy, k=4*(iy*w+ix)+1;
            const a=reference[k]*(1-tx)+reference[k+4]*tx;
            const b=reference[k+w*4]*(1-tx)+reference[k+w*4+4]*tx;
            rollErrors[Math.round(Math.abs(roll[4*(j*w+i)+1]-(a*(1-ty)+b*ty)))]++;
            nr++;
          }
          let rollP99=0, cum=rollErrors[0]; while(cum<nr*.99) cum+=rollErrors[++rollP99];
          cam.quaternion.copy(poseQ);
          let sum=0,n=0;
          // Exact pixel registration: shift the projection across the weather sampling
          // grid. Compare the SAME world rays, including the horizon and sea edges.
          for (const [dx,dy] of [[1,1],[3,2],[5,-3],[-4,1]]) {
            cam.setViewOffset(w,h,dx,dy,w,h); const img=read();
            for(let j=8;j<h-8;j+=2) for(let i=8;i<w-8;i+=2) {
              const a=(j*w+i)*4,b=((j-dy)*w+i+dx)*4;
              const err=Math.abs(reference[b+1]-img[a+1]);
              histogram[err]++; sum+=err;n++;
            }
          }
          cam.clearViewOffset();
          // Fly along a short transect at fixed attitude. A smooth density field
          // changes almost linearly over these one-metre steps. Count isolated jumps.
          let prev=reference, older=null, spike=0, count=0;
          for(let frame=1;frame<=8;frame++) {
            cam.position.x=-700+frame; cam.position.y=y+frame*0.12; sky.position.copy(cam.position);
            const img=read();
            if(older) for(let i=1;i<img.length;i+=16) {
              if(Math.abs(img[i]-2*prev[i]+older[i])>=8) spike++;count++;
            }
            older=prev;prev=img;
          }
          const times=[],px=new Uint8Array(4);
          for(let i=0;i<16;i++) {
            cam.quaternion.copy(poseQ);cam.rotateZ(i*0.008);
            const start=performance.now();render();gl.readPixels(0,0,1,1,gl.RGBA,gl.UNSIGNED_BYTE,px);
            if(i>=4) times.push(performance.now()-start);
          }
          times.sort((a,b)=>a-b);
          let p99=0,total=histogram[0]; while(total<n*.99) total+=histogram[++p99];
          results.push({y,w,h,phaseMean:+(sum/n).toFixed(3),phaseP99:p99,
            phaseOutliers:histogram.slice(5).reduce((a,b)=>a+b),spikesPerMillion:Math.round(1e6*spike/count),
            rollP99,medianMs:+times[6].toFixed(1)});
        }
        const [alt,slope] = poses[0];
        cam.position.set(-700,alt,2800);cam.lookAt(-180,alt+slope*3000,-200);
        g.sky.setAir(alt<700 && wx!=='fog' ? 1 : 0);
        g.sky.update(cam.position);g.water.update(0,cam.position);
        if(g.rain) g.rain.lines.visible=false;
        g.deck.update(cam,7000,32000);g.deck.prepare(r,cam);r.render(g.scene,cam);
        document.head.insertAdjacentHTML('beforeend','<style>body * {visibility:hidden} canvas.gl {visibility:visible}</style>');
        sea.geometry.dispose();sea.material.dispose();return results;
      })()`);
      console.log('Motion',wx,q,JSON.stringify(series),'full flight',flightPerf);
      await capture('motion-'+wx+'-'+q);
      for (const sample of series) {
        assert.ok(sample.phaseMean<0.12 && sample.phaseP99<=2 && sample.phaseOutliers<1500, 'view shift: '+JSON.stringify(sample));
        assert.ok(sample.spikesPerMillion<250 && sample.rollP99<=3, 'flight or bank: '+JSON.stringify(sample));
      }
      assert.deepEqual(errors,[]);
      continue;
    }
    if (desktop) {
      // Let streaming and shader compilation settle with the normal simulation
      // loop running. Sample actual presentation intervals, including missed frames.
      const result = await evaluate(`(async () => {
        const g = window.__sim, gl = g.renderer.getContext(), info = gl.getExtension('WEBGL_debug_renderer_info');
        const tick = () => new Promise(resolve => requestAnimationFrame(resolve));
        for (let i=0; i<65; i++) await tick();
        let prev = await tick();
        const times = [];
        for (let i=0; i<100; i++) {
          const now = await tick(); times.push(now - prev); prev = now;
        }
        times.sort((a,b) => a-b);
        return {gpu:info && gl.getParameter(info.UNMASKED_RENDERER_WEBGL), width:gl.drawingBufferWidth,
          height:gl.drawingBufferHeight, fps:100000/times.reduce((a,b)=>a+b), median:times[50], p95:times[94]};
      })()`);
      console.log(wx, JSON.stringify(result));
      const redraw = await evaluate(`(() => {
        const g = window.__sim, cam = g.flightCam.camera, r = g.renderer, gl = r.getContext();
        r.setAnimationLoop(null);
        // Compare completed redraws at the same resolution even when different
        // flights chose different adaptive scales during presentation timing.
        r.setPixelRatio(1);
        const pt = g.aircraft.state.pos, sample = new Uint8Array(4), result = {};
        for (const [name, height, pitch] of [['above',3600,-0.48],['below',160,0.07]]) {
          cam.position.set(pt.x,height,pt.z);
          cam.lookAt(pt.x+150,height+pitch*3000,pt.z-3000);
          g.sky.update(cam.position); g.water.update(0,cam.position);
          const times = [];
          for (let i=0; i<18; i++) {
            const start = performance.now();
            g.deck.update(cam,4600,15500);
            g.deck.prepare(r,cam);
            r.render(g.scene,cam);
            gl.readPixels(0,0,1,1,gl.RGBA,gl.UNSIGNED_BYTE,sample);
            if (i>=4) times.push(performance.now()-start);
          }
          times.sort((a,b)=>a-b);
          result[name] = Math.round(times[7]*10)/10;
        }
        return result;
      })()`);
      console.log(wx, 'median completed redraw ms', JSON.stringify(redraw));
      if (wx === 'clear') clearReference = redraw.above;
      else if (clearReference !== undefined)
        assert.ok(redraw.above < 2*clearReference+4, wx + ' cloud view exceeded twice the clear redraw time plus 4 ms');
      assert.deepEqual(errors, []);
      continue;
    }
    await evaluate('window.__sim.renderer.setAnimationLoop(null)');
    await capture(wx + '-' + q);
    if (wx === 'rain') {
      const deckPixels = await evaluate(`(async () => {
        const T = await import('/node_modules/.vite/deps/three.js');
        const g = window.__sim, r = g.renderer, cam = g.flightCam.camera, gl = r.getContext();
        document.head.insertAdjacentHTML('beforeend','<style>body * {visibility:hidden} canvas.gl {visibility:visible}</style>');
        const {x,z} = g.aircraft.state.pos;
        cam.position.set(x,3600,z);
        cam.lookAt(x+300,0,z-4500);
        g.sky.update(cam.position); g.sky.setAir(0); g.water.update(0,cam.position);
        g.rain.lines.visible=false;
        g.deck.update(cam,6000,22000);
        g.deck.prepare(r,cam);
        const scene = new T.Scene(), mat = new T.MeshBasicMaterial({toneMapped:false});
        const ground = new T.Mesh(new T.PlaneGeometry(200000,200000),mat);
        ground.rotation.x = -Math.PI/2;
        ground.position.set(x,0,z);
        scene.add(ground); g.deck.watch(scene);
        const pixels = colour => {
          mat.color.setHex(colour); r.render(scene,cam);
          const data = new Uint8Array(gl.drawingBufferWidth*gl.drawingBufferHeight*4);
          gl.readPixels(0,0,gl.drawingBufferWidth,gl.drawingBufferHeight,gl.RGBA,gl.UNSIGNED_BYTE,data);
          return data;
        };
        const white=pixels(0xffffff), black=pixels(0);
        let maxLeak=0, minBrightness=255, maxBrightness=0;
        for (let i=0;i<white.length;i+=4) {
          maxLeak=Math.max(maxLeak,white[i]-black[i]);
          minBrightness=Math.min(minBrightness,black[i]); maxBrightness=Math.max(maxBrightness,black[i]);
        }
        r.render(g.scene,cam);
        mat.dispose(); ground.geometry.dispose();
        return {maxLeak,minBrightness,maxBrightness};
      })()`);
      assert.ok(deckPixels.maxLeak <= 3 && deckPixels.maxBrightness-deckPixels.minBrightness > 12, JSON.stringify(deckPixels));
      await capture('rain-above');
      const curtain = await evaluate(`(async () => {
        const T = await import('/node_modules/.vite/deps/three.js');
        const g = window.__sim, r = g.renderer, cam = g.flightCam.camera, gl = r.getContext();
        const {x,z} = g.aircraft.state.pos;
        // Find a core close to the streamed world and a dry vantage over low ground.
        let cell, best = Infinity;
        for (let dz=-5500; dz<=5500; dz+=250) for (let dx=-5500; dx<=5500; dx+=250) {
          const cx=x+dx, cz=z+dz, ex=cx+1150, ez=cz+2650;
          if (Math.hypot(dx,dz)>=best || g.deck.rainAt(cx,130,cz)<0.98 ||
              g.deck.rainAt(ex,130,ez)>0.01 || g.gen.heightAt(ex,ez)>70) continue;
          best = Math.hypot(dx,dz); cell={cx,cz,ex,ez};
        }
        if (!cell) throw Error('No nearby shower edge');
        const {cx,cz,ex,ez}=cell;
        cam.position.set(ex,130,ez); g.sky.setAir(1); g.sky.update(cam.position); g.water.update(0,cam.position);
        const scene=new T.Scene(), mat=new T.MeshBasicMaterial({toneMapped:false});
        const target=new T.Mesh(new T.PlaneGeometry(11000,11000),mat);
        scene.add(target); g.deck.watch(scene);
        const range=Math.hypot(ex-cx,ez-cz)+600;
        const scores=[];
        // Identical targets at equal range, looking into a cell and along dry spokes.
        for (let i=0; i<16; i++) {
          const angle=Math.atan2(cx-ex,cz-ez)+i*Math.PI/8;
          target.position.set(ex+Math.sin(angle)*range,130,ez+Math.cos(angle)*range);
          cam.lookAt(target.position); target.quaternion.copy(cam.quaternion);
          g.deck.update(cam,5500,16000); g.deck.prepare(r,cam);
          const px=new Uint8Array(4);
          const read=c=>{mat.color.setHex(c);r.render(scene,cam);
            gl.readPixels(gl.drawingBufferWidth>>1,gl.drawingBufferHeight>>1,1,1,gl.RGBA,gl.UNSIGNED_BYTE,px);return px[0];};
          scores.push(read(0xffffff)-read(0));
        }
        // Frame the boundary between wet and dry air at the same range.
        let edge=0;
        for (let i=1;i<scores.length;i++)
          if (Math.abs(scores[i]-scores[(i+1)%16]) > Math.abs(scores[edge]-scores[(edge+1)%16])) edge=i;
        const heading=Math.atan2(cx-ex,cz-ez)+(edge+0.5)*Math.PI/8;
        cam.lookAt(ex+range*Math.sin(heading),230,ez+range*Math.cos(heading));
        g.deck.prepare(r,cam); r.render(g.scene,cam);
        mat.dispose(); target.geometry.dispose();
        return {wet:scores[0],dry:Math.max(...scores),atEye:g.deck.rainAt(ex,130,ez)};
      })()`);
      assert.ok(curtain.atEye<0.01 && curtain.wet<160 && curtain.dry>230, JSON.stringify(curtain));
      await capture('rain-curtain');
      console.log('Rain deck and shower contrast', deckPixels, curtain);
    }
    if (wx === 'clear') {
      const roof = await evaluate(`(() => {
        const {position:p,color:c} = window.__sim.terrain.houseGeo.attributes;
        let high=-Infinity,low=Infinity,ridgeWidth=0,eaveWidth=0;
        for (let i=0;i<p.count;i++) if (c.getX(i)<0.8) {
          high=Math.max(high,p.getY(i)); low=Math.min(low,p.getY(i));
        }
        for (let i=0;i<p.count;i++) if (c.getX(i)<0.8) {
          if (p.getY(i)>high-0.001) ridgeWidth=Math.max(ridgeWidth,Math.abs(p.getZ(i)));
          if (p.getY(i)<low+0.001) eaveWidth=Math.max(eaveWidth,Math.abs(p.getZ(i)));
        }
        return {high,low,ridgeWidth,eaveWidth};
      })()`);
      assert.ok(roof.high>1.4 && Math.abs(roof.low-1)<0.001 && roof.ridgeWidth<0.001 && roof.eaveWidth>0.5, JSON.stringify(roof));
    }
    if (nativeGpu) {
      const perf = await evaluate(`(() => {
        const g = window.__sim, gl = g.renderer.getContext();
        const info = gl.getExtension('WEBGL_debug_renderer_info');
        const times = [];
        for (let i = 0; i < 8; i++) {
          const t = performance.now();
          g.deck.prepare(g.renderer, g.flightCam.camera);
          g.renderer.render(g.scene, g.flightCam.camera);
          gl.readPixels(0,0,1,1,gl.RGBA,gl.UNSIGNED_BYTE,new Uint8Array(4));
          if (i > 1) times.push(performance.now() - t);
        }
        times.sort((a,b) => a-b);
        return [info ? gl.getParameter(info.UNMASKED_RENDERER_WEBGL) : 'WebGL2',gl.drawingBufferWidth,gl.drawingBufferHeight,times[3]];
      })()`);
      console.log(wx, q, 'warm redraw (GPU readback included)', perf);
    }
    if (wx === 'fair') {
      // Face a real cumulus from its condensation level instead of seeing
      // only the bases from short final.
      const density = await evaluate(`(() => {
        const g = window.__sim, cam = g.flightCam.camera;
        let hit;
        for (let x=-3500; x<=3500 && !hit; x+=100)
          for (let z=-3500; z<=3500 && !hit; z+=100)
            if (g.deck.densityAt(x, 1210, z) > 0.99) hit = [x,1210,z];
        if (!hit) return 0;
        cam.position.set(hit[0]+50,hit[1]+160,hit[2]+1800);
        cam.lookAt(...hit);
        g.sky.update(cam.position); g.water.update(0,cam.position);
        g.deck.update(cam,3500,11500);
        g.deck.prepare(g.renderer,cam);
        g.aircraft.model.visible=false;
        g.renderer.render(g.scene,cam);
        return g.deck.densityAt(...hit);
      })()`);
      assert.ok(density > 0.99);
      await capture('cumulus-flank');
    }
    if (wx === 'fog') {
      const {values:samples, paths} = await evaluate(`(async () => {
        const g = window.__sim;
        const { Mesh, Scene, MeshBasicMaterial, PlaneGeometry, PerspectiveCamera } = await import('/node_modules/.vite/deps/three.js');
        const scene = new Scene(), camera = new PerspectiveCamera(55, 1, 0.1, 10000);
        camera.position.set(-700, 15, 2800);
        const target = new Mesh(new PlaneGeometry(1, 1), new MeshBasicMaterial({color:0, toneMapped:false}));
        scene.add(target);
        g.deck.watch(scene);
        g.deck.update(camera, 4600, 11500);
        g.deck.prepare(g.renderer,camera);
        const gl = g.renderer.getContext(), px = new Uint8Array(4), values = [];
        for (const distance of [5, 100, 125, 143, 150, 200, 350, 700, 1800]) {
          target.position.copy(camera.position);
          target.position.z -= distance;
          target.scale.setScalar(distance);
          g.renderer.render(scene, camera);
          gl.readPixels(gl.drawingBufferWidth >> 1, gl.drawingBufferHeight >> 1, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
          values.push(px[0]);
        }
        const lamp = new MeshBasicMaterial({color:0xffffff,toneMapped:false, userData:{weatherLamp:true}});
        const light = new Mesh(target.geometry,lamp);
        scene.add(light);
        light.visible = false;
        const contrast = (y, upward, luminous) => {
          const obj = luminous ? light : target;
          light.visible = luminous; target.visible = !luminous;
          camera.position.set(-700,y,2800);
          obj.position.copy(camera.position);
          obj.position.y += upward ? 699 : 0;
          obj.position.z -= upward ? 25 : 700;
          obj.scale.setScalar(700);
          camera.lookAt(obj.position);
          g.deck.prepare(g.renderer,camera);
          obj.quaternion.copy(camera.quaternion);
          const read = white => {
            obj.material.color.setHex(white ? 0xffffff : 0);
            g.renderer.render(scene,camera);
            gl.readPixels(gl.drawingBufferWidth >> 1,gl.drawingBufferHeight >> 1,1,1,gl.RGBA,gl.UNSIGNED_BYTE,px);
            return px[0];
          };
          return read(true) - read(false);
        };
        const paths = [contrast(30,false,false), contrast(30,false,true), contrast(110,true,false), contrast(330,false,false)];
        lamp.dispose(); target.material.dispose(); target.geometry.dispose();
        return {values, paths};

      })()`);
      assert.ok(samples[0] < samples[1] && samples[5] < samples[6] && samples[6] < samples[7], 'fog builds progressively: ' + samples);
      assert.ok(samples[4] - samples[2] < 14 && samples[7] > 45, 'smooth across former wall: ' + samples);
      assert.ok(paths[0] > 4 && paths[0] < 28 && paths[1] > paths[0] &&
        paths[2] > paths[1] * 2 && paths[3] >= 250, 'sightline contrasts: ' + paths);
      const reports = await evaluate(`[window.__sim.deck.report(-700,8,2800,0),window.__sim.deck.report(-700,350,2800,0)]`);
      assert.match(reports[0], /FOG · VIS 700 M/);
      assert.match(reports[1], /VIS 10\+ KM/);
      const replay = await evaluate(`(() => {
        const g = window.__sim;
        const snapshot = () => [g.flightSeed, g.ilsTuned.ident, ...g.aircraft.state.pos.toArray(), g.windFromDeg, g.windKt, ...g.deck.drift.toArray()];
        g.startFlight(true);
        const initial = snapshot();
        g.updateFlightWind(11);
        g.pause();
        g.screens.pauseEl.querySelector('.repeat-approach').click();
        return [initial, snapshot()];
      })()`);
      assert.deepEqual(replay[0], replay[1]);
      // Fly the ILS with the ordinary input, autopilot, wind, physics and
      // landing grading. Only drawing is decoupled from the fixed trial clock.
      const shortFinal = await evaluate(`(() => {
        const g = window.__sim;
        // Let normal world streaming catch up at the test aircraft position.
        for (let i = 0; i < 5000 && g.state === 'flying' && g.aircraft.state.pos.y > 45; i++) {
          g.simTime += 1/30;
          g.flyFrame(1/30);
        }
        g.frame();
        return {y:g.aircraft.state.pos.y, density:g.deck.densityAt(g.aircraft.state.pos.x,g.aircraft.state.pos.y,g.aircraft.state.pos.z)};
      })()`);
      assert.ok(shortFinal.y < 46 && shortFinal.density > 0.5, JSON.stringify(shortFinal));
      await capture('fog-short-final-' + q);
      const result = await evaluate(`(() => {
        const g = window.__sim;
        for (let i = 0; i < 6000 && g.state === 'flying'; i++) {
          g.simTime += 1/30;
          g.flyFrame(1/30);
        }
        return {state:g.state, grade:g.lastLanding?.score.score, crash:g.aircraft.state.crashReason};
      })()`);
      assert.equal(result.state, 'victory', JSON.stringify(result));
      assert.ok(result.grade > 65, JSON.stringify(result));
      console.log('Dawn approach', q, result, 'contrasts (runway/lamp/up/clear)', paths);
      console.log(wx, q, 'pixel samples', samples.join(', '), 'and replay matched');
      const restart = await evaluate(`(() => {
        const g = window.__sim;
        g.autoFly = false;
        const url = new URL(location.href);
        url.searchParams.delete('wind');
        history.replaceState(null, '', url);
        const a = () => [g.flightSeed,g.ilsTuned.ident,g.windKt,g.windFromDeg,...g.aircraft.state.pos.toArray(),...g.deck.drift.toArray()];
        g.startFlight(false);
        const first = a();
        g.startFlight(true);
        const retry = a();
        g.startFlight(false);
        return [first,retry,a()];
      })()`);
      assert.deepEqual(restart[0], restart[1]);
      assert.notDeepEqual(restart[1], restart[2]);
      assert.ok(restart[0][2] <= 5 && restart[2][2] <= 5, 'Fog wind range');
    } else console.log(wx, q, 'rendered');
    if (errors.length) throw Error(errors.join('\n'));
  }
} finally {
  active = false;
  ws?.close();
  proc.kill();
  if (proc.exitCode === null && proc.signalCode === null) await new Promise(resolve => proc.once('exit', resolve));
  // mkdtemp created this unique directory specifically for this test.
  if (path.dirname(profile) === path.resolve(tmpdir()) && path.basename(profile).startsWith('slipstream-weather-'))
    await rm(profile, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
}
