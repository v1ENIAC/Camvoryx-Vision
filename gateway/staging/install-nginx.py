from pathlib import Path
import argparse
import json
import re
import tempfile
import shutil
import subprocess


parser = argparse.ArgumentParser()
parser.add_argument("--production", action="store_true")
production = parser.parse_args().production
root = Path("/opt/camvoryx-gateway/navigation" if production else "/opt/camvoryx-staging/staging")
sites = (
    [(Path("/etc/nginx/sites-available/tienediaga-production"), False, "production")]
    if production else [
        (Path("/etc/nginx/sites-available/tienediaga-staging"), False, "local"),
        (Path("/etc/nginx/sites-available/tienediaga-tunnel-staging"), True, "public"),
    ]
)
upstream_port = 19080 if production else 18080
sidebar_script = '<script defer src="/uyeler/panel/camvoryx-link.js?v=2"></script>'
project_button = (
    '<button class="workspace-project-button" type="button" data-project="camvoryx" '
    'aria-controls="workspace-stage" aria-pressed="false">'
    '<span class="workspace-project-number" aria-hidden="true">02</span>'
    '<span class="workspace-project-name">Camvoryx<small>Uzaktan kamera izleme</small></span>'
    '<span class="workspace-project-arrow" aria-hidden="true">↗</span></button>'
)
project_data = {
    "number": "02", "category": "UZAKTAN KAMERA İZLEME", "title": "Camvoryx",
    "description": "Vision kamera yayınını aktarır. Watcher yayını gösterir. Canlı tanılama panelinden RAM ölçümleri ve cihaz logları izlenir.",
    "status": "Canlı" if production else "Staging",
    "page": "/uyeler/panel/camvoryx/",
    "links": [
        {"label": "Canlı tanılama", "url": "/camvoryx-api/diagnostics"},
        {"label": "Vision sürümleri", "url": "https://github.com/v1ENIAC/Camvoryx-Vision/releases/latest"},
        {"label": "Watcher sürümleri", "url": "https://github.com/v1ENIAC/Camvoryx-Watcher/releases/latest"},
    ],
}


def substitute(original, replacement):
    return f"        sub_filter {json.dumps(original, ensure_ascii=False)} {json.dumps(replacement, ensure_ascii=False)};\n"


def panel_script_routes(upstream):
    project_start = "const projects = Object.freeze({"
    buttons = "const projectButtons = [...document.querySelectorAll('.workspace-project-button')];"
    add_button = (
        "if (!document.querySelector('[data-project=camvoryx]')) "
        "document.querySelector('.workspace-project-nav')?.insertAdjacentHTML('beforeend', "
        + json.dumps(project_button, ensure_ascii=False) + "); "
    )
    filters = (
        '        proxy_set_header Accept-Encoding "";\n'
        "        sub_filter_types application/javascript text/javascript;\n"
        + substitute(project_start, project_start + "'camvoryx':" + json.dumps(project_data, ensure_ascii=False) + ",")
        + substitute(buttons, add_button + buttons)
        + substitute("'Cloudflare Coven' : 'Henüz bağlı değil'",
                     "'Cloudflare Coven' : project.title === 'Camvoryx' ? 'Ubuntu tanılama' : 'Henüz bağlı değil'")
        + substitute("'Bu projeye ait sunucu denetimleri ve özel araçlar hazır olduğunda burada açılacak.'",
                     "project.title === 'Camvoryx' ? 'Vision cihazlarının belleğini ve loglarını görüntüle.' : "
                     "'Bu projeye ait sunucu denetimleri ve özel araçlar hazır olduğunda burada açılacak.'")
        + "        sub_filter_once on;\n"
    )
    return f"location = /uyeler/panel/panel.js {{\n{upstream}{filters}}}\n\n"


def web_routes(require_basic):
    basic = (
        '    auth_basic "TieneDiaga Oracle Staging";\n'
        '    auth_basic_user_file /etc/nginx/tienediaga-staging.htpasswd;\n'
        if require_basic else ""
    )
    staging_api = (
        f"include {root}/nginx.conf;\n\n"
        "location = /camvoryx-api/register {\n"
        f"{basic}"
        "    proxy_pass http://127.0.0.1:18742;\n"
        '    proxy_set_header Authorization "";\n'
        "    proxy_http_version 1.1;\n"
        '    proxy_set_header Connection "";\n'
        "}\n\n"
        "location ~ ^/camvoryx-api/diagnostics(?:[./]|$) {\n"
        f"{basic}"
        "    proxy_pass http://127.0.0.1:18742;\n"
        '    proxy_set_header Authorization "";\n'
        "    proxy_http_version 1.1;\n"
        '    proxy_set_header Connection "";\n'
        "    proxy_read_timeout 15s;\n"
        "}\n\n"
    )
    return (("" if production else staging_api) +
        "location = /uyeler/panel/camvoryx-link.js {\n"
        f"{basic}    alias {root}/panel-link.js;\n"
        "}\n\n"
        "location = /uyeler/panel/camvoryx/ {\n"
        f"{basic}"
        "    auth_request /__camvoryx_staging_member;\n"
        "    error_page 403 =302 /uyeler/;\n"
        f"    root {root.parent};\n"
        f"    try_files /{root.name}/workspace.html =404;\n"
        "}\n\n"
        "location = /__camvoryx_staging_member {\n"
        "    internal;\n"
        f"    proxy_pass http://127.0.0.1:{upstream_port}/uyeler/panel/;\n"
        "    proxy_pass_request_body off;\n"
        '    proxy_set_header Content-Length "";\n'
        '    proxy_set_header Authorization "";\n'
        "    proxy_set_header Cookie $http_cookie;\n"
        "    include /etc/tienediaga/nginx-proxy-auth.conf;\n"
        "    proxy_intercept_errors on;\n"
        "    error_page 301 302 303 307 308 401 403 = /__camvoryx_staging_denied;\n"
        "}\n"
        "location = /__camvoryx_staging_denied {\n"
        "    internal;\n"
        "    return 403;\n"
        "}\n"
    )


backup = Path(tempfile.mkdtemp(prefix="tienediaga-camvoryx-panel-", dir="/etc/nginx"))
changed_sites = []
generated_files = []
try:
    for site, require_basic, suffix in sites:
        text = site.read_text()
        matches = list(re.finditer(r"(?ms)^    location / \{\n(.*?)^    \}\n", text))
        if len(matches) != 1:
            raise RuntimeError(f"Expected one workspace upstream block in {site}")
        match = matches[0]
        upstream = match.group(1)
        if f"proxy_pass http://127.0.0.1:{upstream_port};" not in upstream:
            raise RuntimeError(f"Unexpected upstream in {site}")

        generated = root / f"generated-{suffix}.conf"
        if generated.exists():
            shutil.copy2(generated, backup / generated.name)
        generated_files.append(generated)
        nav = (
            '        proxy_set_header Accept-Encoding "";\n'
            f"        sub_filter '</body>' '{sidebar_script}</body>';\n"
            "        sub_filter '/uyeler/panel/panel.js?v=' '/uyeler/panel/panel.js?v=camvoryx2-';\n"
            "        sub_filter_last_modified off;\n"
            "        sub_filter_once on;\n"
        )
        exact_paths = ("/uyeler/panel/", "/uyeler/panel/index.html")
        generated.write_text(
            web_routes(require_basic) + "\n" + panel_script_routes(upstream)
            + "".join(f"location = {path} {{\n{upstream}{nav}}}\n\n" for path in exact_paths)
        )

        include = f"    include {generated};"
        if include not in text:
            shutil.copy2(site, backup / site.name)
            changed_sites.append(site)
            site.write_text(text[:match.start()] + include + "\n\n" + text[match.start():])

    subprocess.run(["nginx", "-t"], check=True)
    subprocess.run(["systemctl", "reload", "nginx"], check=True)
except Exception:
    for site in changed_sites:
        shutil.copy2(backup / site.name, site)
    for generated in generated_files:
        previous = backup / generated.name
        if previous.exists():
            shutil.copy2(previous, generated)
        else:
            generated.unlink(missing_ok=True)
    raise
