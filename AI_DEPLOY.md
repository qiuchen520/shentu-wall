# 给 AI 的部署说明

> 把这一整份文件粘给你的 AI，它就知道该怎么部署这个项目了。
> 人类可以跳过这一页，看 `README.md`。

---

## 0. 你的任务

把一个**零依赖的 Node.js 静态 + API 服务**部署到用户指定的环境，跑起来，并且让
`GET /health` 返回 `{"ok":true,...}`。

不要重构代码。不要引入 npm 依赖。不要改成 TypeScript。不要加数据库。
这个项目故意做成零依赖的，就是为了让任何环境都能一次跑通。

---

## 1. 硬约束（违反必然失败）

| 约束 | 说明 |
|---|---|
| **零依赖** | 只用 Node 内置模块。**不要执行 `npm install`**，`package.json` 里没有任何 dependencies |
| **Node >= 18** | 用了 `URL`、`fetch` 风格写法、`class` 字段。低于 18 会报错 |
| **数据目录必须持久化** | 数据全在 `DATA_DIR/db.json`。不挂卷 = 重启丢数据 |
| **只监听一个端口** | 读 `process.env.PORT`，默认 8080。别改成多端口 |
| **不要开 cluster** | 内存里维护着一份 db，多进程会互相覆盖 |

---

## 2. 项目结构

```
shentu-wall/
├── server.js         ← 唯一的后端文件，约 400 行
├── public/           ← 静态资源，直接由 server.js 托管
├── data/             ← 运行时生成 db.json，必须持久化
└── package.json      ← 只有 start 脚本
```

没有 `node_modules`，没有构建步骤，没有编译产物。

---

## 3. 环境变量

```
PORT=8080          # 监听端口，多数平台会自动注入
HOST=0.0.0.0       # 监听地址
DATA_DIR=./data    # 数据目录，生产环境改成持久卷路径，如 /data
TOKEN=             # 导入口令；留空时只有 127.0.0.1 能调导入接口
```

**部署时务必设置 `TOKEN`**，否则导入接口对外关闭（安全默认值）。

---

## 4. 部署步骤

### 4.1 通用流程（任何 Linux 环境）

```bash
# 1. 确认 Node 版本
node -v            # 必须 >= v18

# 2. 进目录
cd shentu-wall

# 3. 设置环境变量
export PORT=8080
export DATA_DIR=/data          # 换成实际持久目录
export TOKEN=一串随机字符

# 4. 启动（前台先跑，确认没问题）
node server.js
```

看到这些输出就算成功：

```
[时间] 神图君画廊已启动  http://0.0.0.0:8080
[时间] 数据目录 /data
[时间] 作品 0 条 / 作者 0 位
```

### 4.2 验证

```bash
curl http://127.0.0.1:8080/health
# 期望: {"ok":true,"items":0,"authors":0,"uptime":N,"node":"v18+"}

curl -o /dev/null -w '%{http_code}\n' http://127.0.0.1:8080/
# 期望: 200
```

两个都过了才能继续。**不要跳过这一步。**

### 4.3 守护进程

前台跑通之后，用下面任选一个守护：

**systemd（推荐 VPS）**

```bash
bash deploy.sh                 # 自动做完全部步骤
# 或手动:
cp scripts/shentu-wall.service /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now shentu-wall
systemctl status shentu-wall
```

**pm2**

```bash
pm2 start server.js --name shentu-wall
pm2 save && pm2 startup
```

**Docker**

```bash
docker build -t shentu-wall .
docker run -d --name shentu-wall -p 8080:8080 \
  -e TOKEN=xxx -v /data:/app/data --restart unless-stopped shentu-wall
```

### 4.4 反向代理

如果前面有 nginx / caddy，**必须透传这两个头**：

```
proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
proxy_set_header Host $host;
```

`X-Forwarded-For` 很关键 —— 服务端用真实 IP 判断「是不是本机」。
不透传的话所有请求都被当成内网来的，`TOKEN` 就形同虚设。

**代理图片/视频时记得放开响应缓冲**，否则大文件会卡：

```
proxy_buffering off;
proxy_read_timeout 120s;
```

nginx 示例见 `nginx.conf.example`。

---

## 4.5 关于 token —— 唯一需要人类动手的一步

**部署本身不需要 token。** 没有 token 服务照样能起、页面照样能开，只是抓不到数据。

如果你是被叫来部署的 AI，而用户没给 token，**不要自己去生成，也不要改代码绕过**，
直接告诉用户「这一步需要你在手机上做一次」，把下面这段发给他：

```
1. 手机小红书打开「神图君」任意页面
2. 打开 XhsSpy 悬浮窗 → 工具 → 执行 JS
3. 粘这段（把 SERVER 和 TOKEN 换成服务器地址和口令）：

(async function () {
  const SERVER = 'https://你的域名';
  const TOKEN  = '服务器上设的 TOKEN';
  const login = await xhsBridge.callNative('login', { force: true });
  if (!login || !login.code) return '登录失败: ' + JSON.stringify(login);
  const r = await new Promise(res => xhs.request({
    url: 'https://stapi.youpengw.com/minixhs/v1/shentujun/getOpenid',
    method: 'POST',
    data: { code: login.code, appid: '6800e1cb993c2f0001f2dfba', timestamp: Date.now() },
    success: res, fail: () => res(null)
  }));
  const d = r && r.data && r.data.data;
  if (!d) return '换取失败: ' + JSON.stringify(r);
  const resp = await fetch(SERVER + '/api/config', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Token': TOKEN },
    body: JSON.stringify({ xhs_token: d.token, openid: d.openid })
  });
  return '已推送 / ' + await resp.text();
})()

4. 把它返回的字符串发回给我
```

也可以不走接口，直接设两个环境变量：

```
XHS_TOKEN=<返回里的 token>
XHS_OPENID=<返回里的 openid>
```

### 几个必须知道的约束

| 事实 | 后果 |
|---|---|
| token 是 HS256 JWT，密钥在服务端 | **造不出来**。别试，我试过改 `expire_time` 到 2100 年，直接 `-10002` |
| token 有效期 **1 小时** | 过期后所有接口返回「信息有误」，需要重新推一次 |
| `openid` 不随 token 变 | 写一次就行 |
| 一个 token 能抓**全站所有作者** | 不是只能抓自己关注的 |

### 验证 token 还有多久

```bash
curl http://127.0.0.1:8080/api/config
# {"ok":true,"has_token":true,"has_openid":true,"token_expire":1795853608,"now":1795851166}
```

`token_expire - now` 就是剩余秒数，小于 600 就该让用户续了。

---

## 5. 各平台速查

### Render

1. 连 GitHub 仓库，Blueprint 会自动读 `render.yaml`
2. 手动建的话：Environment = Node，Build Command 留空（**不要填 npm install**），
   Start Command = `node server.js`
3. 加一个 Disk，Mount Path 填 `/app/data`，Size 1GB
4. 环境变量里加 `TOKEN`
5. 免费实例会休眠，15 分钟无访问冷启动约 30 秒，正常现象

### Railway

1. 部署后进 Settings → Volumes → 新建 Volume，挂载路径 `/app/data`
2. Variables 里加 `TOKEN`
3. 端口会自动注入 `PORT`，不要手动改

### Fly.io

```bash
fly launch --no-deploy
fly volumes create data --size 1 --region hkg
fly secrets set TOKEN=xxx
fly deploy
fly status
```

`fly.toml` 里已经把 `[mounts]` 指向 `/app/data` 了，别删。

### Vercel / Netlify

**不适合。** 这两个是 Serverless，没有持久磁盘，`db.json` 每次冷启动就重置。
只想要个空画廊看看样子可以跑，但数据留不住。

### 自己的 VPS

```bash
bash deploy.sh
```

脚本会：建 `/opt/shentu-wall` → 拷文件 → 装 service → 生成随机 TOKEN → 启动 → 打印访问地址。

---

## 6. 常见错误对照

| 报错 / 现象 | 原因 | 解决 |
|---|---|---|
| `Cannot find module 'express'` | 有人擅自 `npm i express` 并改了 require | 把代码改回零依赖，删掉 node_modules |
| 启动后 `EADDRINUSE` | 端口被占 | 换 `PORT`，或杀掉旧进程 |
| `/health` 返回 502 | 进程没起来 / 端口不对 | 看进程日志，确认监听地址和平台要求一致 |
| 导入返回 401 | 没带 `X-Token` 或口令不匹配 | 检查 `TOKEN` 环境变量和请求头 |
| 导入返回 `只允许本机` | `TOKEN` 为空且来源不是 127.0.0.1 | 设 `TOKEN` |
| 重启后数据没了 | `DATA_DIR` 在临时文件系统 | 挂持久卷，或把 `DATA_DIR` 指到挂载点 |
| 图片 502 | CDN 拉不到 | 检查服务器出网，`curl -I https://cdn.youpengw.com/...` |
| 页面能开但没图 | 没导入数据 | 见 README 第三节 |
| 中文变乱码 | 前面反代没设 charset | nginx 加 `charset utf-8;` |

---

## 7. 不要做的事

- ⚠️ 请求 `stapi.youpengw.com` 时 **User-Agent 必须带 `xhsminiapp`**，否则一律
  `{"code":0,"msg":"信息有误"}`。这一条踩过坑，别去「优化」掉 UA。
- ⚠️ `/photoList` 固定每页返回 30 条，**传 `limit` 无效**。翻页判断不能写
  `list.length < limit`，会一页就停。
- ❌ 不要把这个服务改成多进程 / cluster 模式
- ❌ 不要把 `data/db.json` 提交到 git（`.gitignore` 已经排除了）
- ❌ 不要给导入接口加跨域限制 —— 手机上的插件要直接 POST 过来

---

## 8. 跑通之后的样子

- `GET /` 一个深色瀑布流画廊
- `GET /api/stats` 有数字
- 手机插件推一次数据，刷新页面能看到新的卡片
- 点卡片出大图 / 播视频，底部两个按钮「下载原文件」「直链打开」

到这里就算部署完成了。
