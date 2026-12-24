# AI Credits Hub 镜像：Python 3.11（标准库 + cryptography）+ Node 22（运行 dsh-checkin-all 签到引擎）
FROM node:22.23.2-bookworm-slim AS nodebin
FROM python:3.11-slim-bookworm

COPY --from=nodebin /usr/local/bin/node /usr/local/bin/node
COPY --from=nodebin /usr/local/lib/node_modules /usr/local/lib/node_modules
RUN ln -sf /usr/local/lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm || true

ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 TZ=Asia/Shanghai
RUN python -m pip install --no-cache-dir cryptography==51.0.1 -i https://pypi.org/simple || \
    python -m pip install --no-cache-dir cryptography==51.0.1 -i https://pypi.tuna.tsinghua.edu.cn/simple

WORKDIR /app
COPY . /app

# 签到引擎 dsh-checkin-all（MIT）直接从 npm 安装固定版本，落到 /app/engine/package
RUN mkdir -p /tmp/dsh && cd /tmp/dsh && npm pack dsh-checkin-all@1.5.15 --silent && \
    tar -xzf dsh-checkin-all-1.5.15.tgz && mv package /app/engine/package && rm -rf /tmp/dsh

RUN mkdir -p /app/data && node -v && python -V

EXPOSE 18710
CMD ["python", "server.py"]