from pathlib import Path
import re
import tempfile
import shutil
import subprocess


root = Path("/opt/camvoryx-staging/staging")
sites = [
    (Path("/etc/nginx/sites-available/tienediaga-staging"), False),
    (Path("/etc/nginx/sites-available/tienediaga-tunnel-staging"), True),
]
sidebar_script = '<script defer src="/uyeler/panel/camvoryx-link.js"></script>'


def web_routes(require_basic):
    basic = (
        '    auth_basic "TieneDiaga Oracle Staging";\n'
        '    auth_basic_user_file /etc/nginx/tienediaga-staging.htpasswd;\n'
        if require_basic else ""
    )
    return (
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
        "location = /uyeler/panel/camvoryx-link.js {\n"
        f"{basic}    alias {root}/panel-link.js;\n"
        "}\n\n"
        "location = /uyeler/panel/camvoryx/ {\n"
        f"{basic}"
        "    auth_request /__camvoryx_staging_member;\n"
        "    error_page 403 =302 /uyeler/;\n"
        f"    root {root.parent};\n"
        "    try_files /staging/workspace.html =404;\n"
        "}\n\n"
        "location = /__camvoryx_staging_member {\n"
        "    internal;\n"
        "    proxy_pass http://127.0.0.1:18080/uyeler/panel/;\n"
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


backup = Path(tempfile.mkdtemp(prefix="tienediaga-camvoryx-staging-", dir="/etc/nginx"))
changed_sites = []
generated_files = []
try:
    for site, require_basic in sites:
        text = site.read_text()
        matches = list(re.finditer(r"(?ms)^    location / \{\n(.*?)^    \}\n", text))
        if len(matches) != 1:
            raise RuntimeError(f"Expected one staging upstream block in {site}")
        match = matches[0]
        upstream = match.group(1)
        if "proxy_pass http://127.0.0.1:18080;" not in upstream:
            raise RuntimeError(f"Unexpected upstream in {site}")

        generated = root / f"generated-{'public' if require_basic else 'local'}.conf"
        if generated.exists():
            shutil.copy2(generated, backup / generated.name)
        generated_files.append(generated)
        nav = (
            '        proxy_set_header Accept-Encoding "";\n'
            f"        sub_filter '</body>' '{sidebar_script}</body>';\n"
            "        sub_filter_once on;\n"
        )
        exact_paths = ("/uyeler/panel/", "/uyeler/panel/index.html")
        generated.write_text(
            web_routes(require_basic) + "\n"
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
