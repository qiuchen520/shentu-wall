# 神图君作品集 · 服务端

一个零依赖的 Node.js 图片/视频画廊，专门放从「神图君」小程序里抓下来的作品。
部署完之后任何设备打开网址就能看、能下原图，不用装小红书。

---

## 一、它是怎么拿到数据的

**服务端自己抓。** 不需要手机参与，不需要插件，装好配一个 token 就能拉。

一开始我以为服务端发不了请求（外面怎么发都返回「信息有误」），后来抓了一下宿主
`xhs.request` 实际发出的请求头，发现**没有任何 cookie、没有 token 头、没有身份票据**，
只有两样东西：

```
User-Agent: Dalvik/2.1.0 (Linux; U; Android 10; ...) discover/9.53.3 xhsminiapp/3.152.1
Referer:    https://www.xiaohongshu.com/6800e1cb993c2f0001f2dfba/1.0.15   ← 其实不重要
```

服务端认的是 **UA 里的 `xhsminiapp`**。之前一直失败是因为我用了微信的 UA
（`MicroMessenger/8.0.40`），跟这个接口八竿子打不着。

实测对照：

| UA | Referer | sign | 结果 |
|---|---|---|---|
| 小程序 UA | 有 | 有 | ✅ success |
| 小程序 UA | **无** | 有 | ✅ success |
| 普通 UA | 有 | 有 | ❌ 信息有误 |
| 小程序 UA | 有 | **无** | ❌ 当前访问人数过多 |

所以三个条件缺一不可：**小程序 UA + 真实 openid + 正确 sign**。

数据流现在就一条线：

```
server.js  ──POST photoList──▶  stapi.youpengw.com
   │                               │
   └──── 拿到 url 列表 ◀────────────┘
              │
              ▼
          data/db.json  ──▶  网页画廊 / 代理 / 下载
```

手机端的 XhsSpy 插件现在只剩一个作用：**帮你换 token**（见第三节）。

---

## 一·补、关于 token

token 是 JWT（HS256），**没法自己造**。我试过把 payload 里的 `expire_time` 改成
2100 年、签名随便填，直接判 `-10002 参数异常`。密钥在服务端，这条路走不通。

`openid` 倒是不随 token 变，一个 token 能抓全站**所有作者**的作品。

token 有效期 **1 小时**，过期就 `信息有误`。刷新方式见第三节。

---

## 二、三步跑起来

```bash
# 1. 进目录（不需要 npm install，零依赖）
cd shentu-wall

# 2. 设个导入口令（不设的话只有本机能导入）
export TOKEN=你随便想个口令

# 3. 启动
node server.js
```

打开 `http://127.0.0.1:8080` 就能看到了。

Node 版本要求 **18 或更高**。检查：`node -v`。

---

## 三、配 token 和抓数据

### 3.1 拿到 token 和 openid

token 一小时过期，**必须从手机上的小红书里拿**，服务器没法自己续。

1. 小红书里打开神图君（随便哪个页面）
2. XhsSpy 悬浮窗 → 工具 → 执行 JS
3. 粘这段，把 `SERVER` 和 `TOKEN` 换成你自己服务器的：

```js
(async function () {
  const SERVER = 'https://你的域名';
  const TOKEN  = '你在服务器上设的 TOKEN';

  // 1. 强制登录拿 code（渲染层没有 xhs.login，但底层桥有）
  const login = await xhsBridge.callNative('login', { force: true });
  if (!login || !login.code) return '登录失败: ' + JSON.stringify(login);

  // 2. code 换 openid + token
  const r = await new Promise(res => xhs.request({
    url: 'https://stapi.youpengw.com/minixhs/v1/shentujun/getOpenid',
    method: 'POST',
    data: { code: login.code, appid: '6800e1cb993c2f0001f2dfba', timestamp: Date.now() },
    success: res, fail: () => res(null)
  }));
  const d = r && r.data && r.data.data;
  if (!d) return '换取失败: ' + JSON.stringify(r);

  // 3. 推给服务器
  const resp = await fetch(SERVER + '/api/config', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Token': TOKEN },
    body: JSON.stringify({ xhs_token: d.token, openid: d.openid })
  });
  return '已推送 token，有效期到 ' +
    new Date(JSON.parse(atob(d.token.split('.')[1].replace(/-/g,'+').replace(/_/g,'/')))
      .expire_time * 1000).toLocaleString() + ' / ' + await resp.text();
})()
```

这条链路的关键是 `xhsBridge.callNative('login', {force:true})` —— 它会强制重新走
一次登录，返回 `{code:"e55f5c62...", errMsg:"login:ok"}`。不用让用户退出重登，
也不用碰缓存。

### 3.2 服务器抓一个作者

```bash
curl 'http://127.0.0.1:8080/api/pull?homepage_id=1496151&uid=99913&pages=20&k=你的TOKEN'
```

返回：

```json
{"ok":true,"homepage_id":"1496151","total":334,"added":334,"skipped":0,"fetched":334}
```

实测 334 个作品 **12.1 秒**抓完，服务端固定每页 30 条（传 `limit` 没用），
脚本自己翻页、去重、落盘，页间隔 350ms。

`uid` 怎么来？在作者主页上，`homepage_id` 和 `uid` 是一对，从页面缓存里能读到
（`homepageInfo_<id>` 那条）。

### 3.3 检查凭证状态

```bash
curl http://127.0.0.1:8080/api/config
# {"ok":true,"has_token":true,"has_openid":true,"token_expire":1795853608,"now":1795851166}
```

`token_expire` 减去 `now` 就是剩余秒数，小于 600 就该续了。

### 3.4 或者让插件直接推 URL

不想让服务器抓也行，插件抓到 URL 后可以直接 POST 过来（老路子，仍然保留）：

```bash
curl -X POST http://127.0.0.1:8080/api/import \
  -H 'Content-Type: application/json' -H 'X-Token: 你的口令' \
  -d '{"author":{"homepage_id":1496151,"uid":99913,"name":"556"},
       "items":[{"id":"p1","url":"https://cdn.youpengw.com/...","type":"video"}]}'
```

去重靠 `id`，重复推不会产生重复记录。

---

## 四、接口

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/health` | 健康检查，返回条数和 Node 版本 |
| GET | `/api/stats` | 总数、图片数、视频数、作者数 |
| GET | `/api/authors` | 作者列表，带各作者作品数 |
| GET | `/api/list` | 作品分页。参数：`author` `type` `q` `page` `limit` |
| GET | `/api/pull` | **服务端自己抓**。参数：`homepage_id` `uid` `pages`，要口令 |
| GET/POST | `/api/config` | 查看 / 更新 token 和 openid |
| POST | `/api/import` | 插件推 URL 导入（备用），需要 `X-Token` 或 `?k=` |
| GET | `/p/<id>` | 代理原文件（视频加 `?t=thumb` 拿封面） |
| GET | `/d/<id>` | 强制下载（带 Content-Disposition） |
| GET | `/` | 网页画廊 |

返回都是 JSON，错误形如 `{"ok":false,"error":"..."}`。

---

## 五、部署

### Docker（最省事）

```bash
docker build -t shentu-wall .
docker run -d --name shentu-wall -p 8080:8080 \
  -e TOKEN=你的口令 \
  -v $(pwd)/data:/app/data \
  shentu-wall
```

`-v` 一定要挂，不然容器重建数据就没了。

或者：

```bash
docker compose up -d
```

### Render

仓库里有 `render.yaml`，连上 GitHub 仓库后直接 New Blueprint 就行。
注意免费实例的磁盘是临时的，**重启会丢数据**，要持久化就挂 Render Disk 到 `/app/data`。

### Railway

有 `railway.json`，部署后加一个 Volume 挂到 `/app/data`。

### Fly.io

有 `fly.toml`：

```bash
fly launch --no-deploy
fly volumes create data --size 1
fly deploy
```

### 自己的 VPS

```bash
bash deploy.sh
```

脚本会建目录、装 systemd 服务、设开机自启。

---

## 六、环境变量

| 变量 | 默认 | 说明 |
|---|---|---|
| `PORT` | `8080` | 监听端口 |
| `HOST` | `0.0.0.0` | 监听地址 |
| `DATA_DIR` | `./data` | 数据目录，**记得挂持久卷** |
| `TOKEN` | 空 | 操作口令。留空则只有本机 127.0.0.1 能调写接口 |
| `XHS_TOKEN` | 空 | 神图君的 JWT，一小时过期。也可以用 `/api/config` 动态写 |
| `XHS_OPENID` | 空 | 你的 openid，64 位 hex，不随 token 变 |

---

## 七、目录结构

```
shentu-wall/
├── server.js              全部后端逻辑，零依赖
├── package.json
├── public/
│   ├── index.html         画廊页面
│   ├── app.js             前端逻辑
│   └── style.css
├── data/
│   └── db.json            运行时生成
├── deploy.sh              VPS 一键部署
├── scripts/
│   └── shentu-wall.service
├── Dockerfile
├── docker-compose.yml
├── render.yaml
├── railway.json
├── fly.toml
├── AI_DEPLOY.md           ← 给 AI 看的部署说明
└── README.md
```

---

## 八、已知限制

1. **token 一小时过期**，服务器没法自己续，得从手机端推一次（见 3.1）
2. **托管平台的磁盘大多不持久**，重启丢数据，务必挂卷
3. **视频没有封面**时列表显示灰块，这是故意的 —— 不然一屏几十个视频会一次拉几百 MB
4. 单进程内存存储 + JSON 落盘，几万条以内没问题，再多该上 SQLite 了
5. `db.json` 是整体重写的，几万条以上写入会变慢

---

## 九、为什么不做会员

神图君那套会员是纯前端判断（`vipInfo.vip == 1`），但它卖的只是「帮你存到相册」
和「不限次数」，**原图 URL 在 `photoList` 的响应里本来就是免费的**。
这个项目直接拿 URL，压根不经过会员那条路径，所以不需要破解任何东西。
