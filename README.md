# 神图君作品集 · 服务端

一个零依赖的 Node.js 图片/视频画廊，专门放从「神图君」小程序里抓下来的作品。
部署完之后任何设备打开网址就能看、能下原图，不用装小红书。

---

## 一、先看清楚这个项目能干什么、不能干什么

**能：**

- 把抓到的作品存成一份 JSON 库
- 网页画廊，瀑布流、按作者筛、按类型筛、无限滚动
- 代理图片和视频（`/p/<id>`），下载原文件（`/d/<id>`）
- 一个 HTTP 接口给手机端（XhsSpy 插件）往里推数据

**不能：**

- **服务端不能自己抓神图君的接口。** 这是硬限制，不是没写完。

原因：神图君的 `/photoList`、`/search`、`/homepageInfo` 这些接口，
服务端校验的是**小红书宿主带上去的身份**。你在服务器上用 Python、Node、curl
发同样的请求，参数一字不差、签名算得完全正确，返回的永远是：

```json
{"code":0,"msg":"信息有误","time":"1795849442","data":null}
```

只有在小程序内部通过 `xhs.request` 发出去的请求才能通。

所以数据流是单向的：

```
手机上的小红书（神图君）         这台服务器
  XhsSpy 插件跑 JS                │
  xhs.request 翻页拿 URL   ──POST──▶  /api/import
                                  │
                                  ▼
                              data/db.json
                                  │
                                  ▼
                              网页画廊 / 代理下载
```

**抓取在手机上，展示在服务器上。** 别想着把抓取逻辑搬到服务器，搬不过去。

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

## 三、数据从哪来

### 3.1 在手机里抓

1. 小红书里打开神图君，进任意一个作者主页
2. 打开 XhsSpy 悬浮窗 → 工具 → 执行 JS
3. 粘下面这段（把 `TOKEN` 和 `SERVER` 换成你自己的）

```js
(async function () {
  const SERVER = 'https://你的域名';
  const TOKEN  = '你设的口令';
  const AID    = 1496151;      // homepage_id
  const UID    = 99913;        // uid
  const APPID  = '6800e1cb993c2f0001f2dfba';
  const OID    = '<你的 openid>';

  const all = [];
  for (let page = 1; page <= 30; page++) {
    const r = await new Promise(res => xhs.request({
      url: 'https://stapi.youpengw.com/minixhs/v1/shentujun/photoList',
      method: 'POST',
      data: {
        homepage_id: AID, classify_id: 0, sort_type: 0, album_id: 0,
        uid: UID, page, limit: 36, action: 'cover',
        version: 1, appid: APPID, openid: OID, timestamp: Date.now()
      },
      success: res, fail: () => res(null)
    }));
    const list = r && r.data && r.data.data && r.data.data.photoList;
    if (!list || !list.length) break;
    for (const p of list) {
      all.push({
        id: String(p.id),
        url: p.video_url || p.url,
        type: p.file_type === 'video' ? 'video' : 'image',
        thumb: p.thumb_url || '',
        date: p.date || '',
        title: p.title || ''
      });
    }
  }

  const resp = await fetch(SERVER + '/api/import', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Token': TOKEN },
    body: JSON.stringify({
      author: { homepage_id: AID, uid: UID, name: '作者名' },
      items: all
    })
  });
  return '抓到 ' + all.length + ' 条 / ' + await resp.text();
})()
```

> `xhs.request` 必须在小程序页面里跑，渲染层和逻辑层都有这个 API。
> 注意渲染层的 `xhs` 是精简版，没有 `downloadFile` / `getStorageSync` / `login`，
> 但 `request` 有，够用了。

### 3.2 或者手动导

```bash
curl -X POST http://127.0.0.1:8080/api/import \
  -H 'Content-Type: application/json' \
  -H 'X-Token: 你的口令' \
  -d '{
    "author": {"homepage_id": 1496151, "uid": 99913, "name": "556"},
    "items": [
      {"id":"p1","url":"https://cdn.youpengw.com/shentu/uploads/xxx.mp4","type":"video","date":"2026-03-04"}
    ]
  }'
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
| POST | `/api/import` | 导入，需要 `X-Token` 或 `?k=` |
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
| `TOKEN` | 空 | 导入口令。留空则只有本机 127.0.0.1 能导入 |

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

1. **服务端抓不了接口**（见第一节），必须靠插件推
2. **托管平台的磁盘大多不持久**，重启丢数据，务必挂卷
3. **视频没有封面**时列表显示灰块，这是故意的 —— 不然一屏几十个视频会一次拉几百 MB
4. 单进程内存存储 + JSON 落盘，几万条以内没问题，再多该上 SQLite 了
5. `db.json` 是整体重写的，几万条以上写入会变慢

---

## 九、为什么不做会员

神图君那套会员是纯前端判断（`vipInfo.vip == 1`），但它卖的只是「帮你存到相册」
和「不限次数」，**原图 URL 在 `photoList` 的响应里本来就是免费的**。
这个项目直接拿 URL，压根不经过会员那条路径，所以不需要破解任何东西。
