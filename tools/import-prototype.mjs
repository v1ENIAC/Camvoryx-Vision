import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';

const source = await readFile(process.argv[2], 'utf8');
const assets = resolve('app/src/main/assets/vision');
let html = source.replaceAll('\r\n', '\n');
const style = html.match(/<style>([\s\S]*?)<\/style>/)[1];
let script = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].at(-1)[1];
html = html.replace(/<script src=[^>]+><\/script>\s*/g, '')
    .replace(/<link [^>]*https:\/\/fonts[^>]*>\s*/g, '')
    .replace(/<script>[\s\S]*?<\/script>/g, '')
    .replace(/<style>[\s\S]*?<\/style>/, '<link rel="stylesheet" href="tailwind.css"><link rel="stylesheet" href="prototype.css"><link rel="stylesheet" href="android.css">')
    .replace(/  <aside [\s\S]*?<\/aside>\n/, '')
    .replace(/<div id="lockscreenOverlay"[\s\S]*?<!-- [^\n]*SİSTEM[^\n]*-->/i, match => match.slice(match.lastIndexOf('<!--')))
    .replace(/<button onclick="toggleLockscreenOverlay\(true\)"[\s\S]+?<\/button>/, '<span id="liveBattery" class="text-[10px] font-bold text-white"></span>')
    .replace(/<div id="viewerSimBar"[\s\S]*?<\/div>\s*<\/div>/, '<div id="viewerSimBar" hidden></div>')
    .replace('>07:25</span>', ' id="deviceBattery">—</span>')
    .replace(/ value="(?:eniac_studio|••••••••••••|Salon Kamera Düğümü)"/g, '')
    .replace('Donanım H.264 Kodlayıcı • Tek Kodlanmış Akış Paylaşımı', 'Doğrudan WebRTC')
    .replace('>v1.0.4</span>', ' id="headerVersion"></span>')
    .replace('>eniac_studio</span> • 2/5 Cihaz', '></span> • <span id="accountDeviceCount">5 cihaz sınırı</span>')
    .replace('v1.0.4 Yüklü', 'Sürüm denetimi')
    .replace('4K/30fps Destekli', 'Kamera bilgisi okunuyor')
    .replace('Seçili lens ile 2160p (4K) en fazla <strong>5 FPS</strong> destekler. Ön kamera seçildiğinde 1440p ve 2160p otomatik devre dışı bırakılır.',
        'Kullanılabilir çözünürlükler seçilen kameranın tam kadraj çıkışına göre belirlenir.')
    .replace('</body>', '<script src="prototype.js"></script><script src="android.js"></script></body>');

const photos = ['1618005182384-a83a8bd57fbe', '1557683316-973673baf926', '1579546929518-9e396f3cc809'];
photos.forEach((photo, index) => {
    html = html.replaceAll(new RegExp('https://images\\.unsplash\\.com/photo-' + photo + '\\?[^\'" ]+', 'g'), 'wall-' + index + '.jpg');
});

const simulations = ['handleAuthSubmit', 'handleLogout', 'toggleBroadcast', 'setBroadcastStatus', 'changeViewerCount',
    'toggleLockscreenOverlay', 'openPermissionPrompt', 'setPermissionState', 'advanceUpdateFlow',
    'completeInstall', 'openLogShareSheet', 'simulateState', 'handleWallpaperUpload'];
for (const name of simulations) {
    const declaration = new RegExp('^    function ' + name + '\\([\\s\\S]*?^    }\\n', 'm');
    if (!declaration.test(script)) throw new Error('Prototype function missing: ' + name);
    script = script.replace(declaration, '');
}
script = script.replace('micEnabled: true', 'micEnabled: false')
    .replaceAll('granted: true', 'granted: false')
    .replace(/^        document\.getElementById\('lockViewerCount'\).*\n/m, '')
    .replace('item.backOnly && state.selectedCamera === \'front\'', 'item.unsupported === true')
    .replace("!(r.backOnly && state.selectedCamera === 'front')", '!r.unsupported')
    .replace('Ön kamera desteklemiyor', 'Bu kamera desteklemiyor')
    .replace("p.style.opacity = Math.max(0.75, panelVal / 100).toFixed(2);", "p.style.setProperty('--panel-alpha', panelVal / 100);");
await writeFile(resolve(assets, 'index.html'), html.replace(/[ \t]+$/gm, '').trimEnd() + '\n');
await writeFile(resolve(assets, 'prototype.css'), style.trim() + '\n');
await writeFile(resolve(assets, 'prototype.js'), script.trim() + '\n');
