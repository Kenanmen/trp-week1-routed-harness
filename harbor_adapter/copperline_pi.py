"""Harbor agent adapter: Harbor's own Pi adapter plus the Copperline router plugin.

Use with:  harbor run --agent harbor_adapter.copperline_pi:CopperlinePi ...
(run from the repository root so `harbor_adapter/` is importable; see scripts/run-harbor.sh)

What it adds to Harbor's Pi adapter (harbor 0.28.0, harbor.agents.installed.pi.Pi):
  1. pins Pi to PI_VERSION unless `--ak version=...` is given;
  2. uploads this repository's plugin into the container and links it into Pi's global extension
     directory, so Pi auto-loads it (no change to Harbor's Pi command line);
  3. traces: pass --ae COPPERLINE_TRACE_DIR=/logs/agent/copperline so the JSONL records land in the
     agent logs dir, which Harbor copies back into the job folder (scripts/run-harbor.sh does this).

Which configuration runs is set with agent env vars (`--ae`), e.g. COPPERLINE_AUTOSELECT=1 for Best,
or COPPERLINE_PIN=A / COPPERLINE_PIN=B for the pinned configurations.
"""

from pathlib import Path, PurePosixPath
import shlex

from harbor.agents.installed.pi import Pi
from harbor.environments.base import BaseEnvironment

PI_VERSION = "1.8.0"
REPO = Path(__file__).resolve().parent.parent
REMOTE_PLUGIN = PurePosixPath("/tmp/copperline-router")
PLUGIN_PARTS = ["extension", "src", "policy", "package.json"]


class CopperlinePi(Pi):
    def __init__(self, *args, **kwargs):
        kwargs.setdefault("version", PI_VERSION)
        super().__init__(*args, **kwargs)

    async def install(self, environment: BaseEnvironment) -> None:
        await super().install(environment)
        await self.exec_as_agent(environment, command=f"mkdir -p {REMOTE_PLUGIN}")
        for part in PLUGIN_PARTS:
            src = REPO / part
            dst = (REMOTE_PLUGIN / part).as_posix()
            if src.is_dir():
                await environment.upload_dir(src, dst)
            else:
                await environment.upload_file(src, dst)
        plugin = shlex.quote(REMOTE_PLUGIN.as_posix())
        await self.exec_as_agent(
            environment,
            command=(
                ". ~/.nvm/nvm.sh; "
                f"cd {plugin} && npm install --omit=dev --ignore-scripts --no-audit --no-fund && "
                # Link into both places Pi may look: the default agent dir and Harbor's isolated one.
                "for d in ~/.pi/agent /tmp/harbor-pi-agent; do "
                f"mkdir -p $d/extensions && ln -sfn {plugin} $d/extensions/copperline; done"
            ),
        )
