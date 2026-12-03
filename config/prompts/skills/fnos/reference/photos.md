# 照片参考

## 授权

Photos 使用当前 profile 的系统 access token，通过 `/ogh/ac/h/*uri` 调用原生 HTTP API。当前命令目标
必须与该 profile 保存的 session 目标一致。没有有效 session 时先执行 OAuth `login`；Photos
不需要额外的应用登录或独立签名。

## 命令索引

| 命令 | 输出 |
| --- | --- |
| `photos folders` | 已加入相册扫描的目录、扫描状态和照片/视频数量 |
| `photos search <keyword>` | 条件搜索的匹配项、时间线和总数 |
| `photos magic-search <描述>` / `photos search <描述> --ai` | 自然语言 AI 搜索，自动检查模型 |
| `photos info <id>` | 文件、拍摄、位置、标签和缩略图字段 |
| `photos preview <id>` | 指定尺寸的绝对预览地址 |
| `photos request <method> <path>` | 未封装端点的原始 HTTP 与业务响应 |

## 响应规则

命名命令会检查 HTTP 状态和业务信封；HTTP 非 2xx、`code != 0` 或缺失 `data` 都会失败。
命名搜索和详情还会把相对的 `*Url` 字段转换为绝对地址。

`photos request` 用于原始端点，不应用命名命令的业务信封检查，输出固定为：

```json
{
  "httpStatus": 200,
  "response": { "code": 0, "msg": "", "data": {} }
}
```

Agent 必须同时确认 `httpStatus` 位于 `200..299` 且 `response.code == 0`。不能只根据 CLI
退出码判断通用请求成功。

## 扫描目录

```bash
fnos-cli photos folders
```

请求 `GET /p/api/v1/photo/folder/list`，没有业务参数。输出 `list[]` 的主要字段：

| 字段 | 类型 | 含义 |
| --- | --- | --- |
| `folderId` | integer | Photos 扫描目录 ID |
| `folderPath` | string | fnOS 目录路径 |
| `photoCount` | integer | 当前索引中的照片数量 |
| `videoCount` | integer | 当前索引中的视频数量 |
| `status` | integer | `0` 扫描中，`1` 完成，`2` 目录异常，`4` 未知 |
| `disable` | integer | 目录是否允许从扫描范围移除 |
| `hasWriteAccess.hasWriteAccess` | boolean | 当前用户是否有写权限 |
| `hasWriteAccess.quotaCurr` | integer | 当前已用配额 |
| `hasWriteAccess.quotaMax` | integer | 最大配额 |
| `isDefault` | boolean | 是否为默认扫描目录 |

目录处于扫描中时数量仍可能变化；目录异常时不要把当前计数表述为最终值。这里统计的是
Photos 索引范围，不等于文件系统中全部图片数量。

## 条件搜索

```bash
fnos-cli photos search IMG --limit 20
fnos-cli photos search 北京 --filter file_type=photo
fnos-cli photos search 北京 --exclude-filter not_geo=1
```

请求 `POST /p/api/v2/search/results`。请求字段：

| 字段 | 必填 | 类型 | 含义 |
| --- | --- | --- | --- |
| `keyword` | 是 | string | 条件搜索关键词；CLI 拒绝空字符串 |
| `limit` | 是 | integer | 返回样本上限，CLI 接受 `1..200`，默认 `20` |
| `filters` | 是 | array | 正向 `{filterName, filterValue}` 条件 |
| `antiFilters` | 否 | array | 排除 `{filterName, filterValue}` 条件 |

`--filter` 和 `--exclude-filter` 使用 `name=value`，可以重复。常见过滤名包括
`file_type`、`is_collect`、`person`、`photo_tag` 和 `file_dir`。`file_type` 常见值包括
`photo`、`video`、`live_photo`、`gif`、`raw`、`360`、`panorama` 和 `screenshot`；其他过滤值
取决于设备上的 Photos 版本和索引内容。

响应主要字段：

| 字段 | 类型 | 含义 |
| --- | --- | --- |
| `list[]` | array | 当前返回的照片/视频样本 |
| `timeline[]` | array | 按 `year`、`month`、`day` 聚合的 `itemCount` |
| `total` | integer | 服务端报告的全部匹配数量，不等于 `list` 长度 |
| `list[].id` | integer | 详情和预览命令使用的照片 ID |
| `list[].category` | string | `photo` 或 `video` |
| `list[].fileName` | string | 文件名 |
| `list[].filePath` | string | fnOS 文件路径 |
| `list[].photoUUID` | string | 照片流地址使用的 UUID |
| `list[].additional.thumbnail.*Url` | string | 已转换为绝对地址的各尺寸预览字段 |

## 照片详情

```bash
fnos-cli photos info <photoId>
```

请求 `GET /p/api/v1/gallery/getOne?id=<photoId>`。除搜索条目字段外，详情常见字段包括
`fileSize`、`width`、`height`、`description`、`photoDateTime`、`timeZoneOffset`、`make`、
`model`、`fumber`、`exposureTime`、`isoSpeedRatings`、`focalLength`、`latitude`、
`longitude`、`ownerId`、`ownerName`、`isCollect`、`isLive` 和标签。

## 预览

```bash
fnos-cli photos preview <photoId> --size m
fnos-cli photos preview <photoId> --size o --open
```

预览先读取 `gallery/getOne`，再从 `additional.thumbnail` 选择地址。尺寸支持 `xxs`、`xs`、
`s`、`m` 和 `o`；`o` 是原图。视频优先返回 `videoUrl`，缺失时回落到 `mUrl`。

输出字段包括 `id`、`fileName`、`category`、`size`、`previewUrl`、`originalUrl`、
`videoUrl` 和 `requiresAuthenticatedBrowserSession`。地址是绝对 URL，但浏览器通常仍需有
已登录 fnOS 的 cookie；不要把它描述为免登录公开链接。

## AI 语义搜索

使用自然语言描述图片，以下两种写法等价：

```bash
fnos-cli photos magic-search "孙悟空搞怪"
fnos-cli photos search "孙悟空搞怪" --ai
fnos-cli photos search "海边日落" --ai --exclude-filter not_geo=1
```

命令自动检查模型就绪状态，再发起 AI 搜索；两步均为查询，无需 `--yes`。
关键词不能为空；支持重复的 `--exclude-filter name=value`。AI 模式不支持 `--limit`
和 `--filter`，显式传入会报参数错误。未传 `--ai` 的 `photos search` 仍是条件搜索。

| 端点 | 请求 | 响应 |
| --- | --- | --- |
| `POST /p/api/v1/magic-search/ready` | 无请求体 | `code == 0` 表示当前模型可用；无需 `data` 字段 |
| `POST /p/api/v1/magic-search/do` | `keyword` 必填；`antiFilters` 为排除条件数组 | `data.list[]` 为本次 AI 命中 |

命名命令直接输出 `data`，结果在 `list`，其中相对 `*Url` 转为绝对 URL。
该接口没有稳定的 `total` 字段，CLI 不补造总数；只报告本次 `list` 返回条数。
从结果选择 `id`，执行 `photos preview <id> --size m` 可获取预览；浏览器仍需已登录。

HTTP 非 2xx、缺少业务码或业务码非零时，命令以非零退出码失败；就绪检查失败后不会
继续搜索。业务码 `4044` 会提示当前模型不支持查询语言，应先在 Photos 切换模型。
其他业务错误保留原始业务码与消息；搜索响应缺少 `data.list` 数组也会失败。
不会自动回退到普通搜索。

排查原始响应时仍可使用通用请求：

```bash
fnos-cli photos request post /api/v1/magic-search/ready --yes
fnos-cli photos request post /api/v1/magic-search/do \
  --json '{"keyword":"海边日落","antiFilters":[]}' --yes
```

通用请求保留原始信封，结果位于 `response.data.list`；必须自行检查 `httpStatus`
和 `response.code`，不能只看进程退出码。通用请求中的相对 URL 未经归一化。

## 通用请求

```bash
fnos-cli photos request get /api/v1/server/sys_info
fnos-cli photos request get /api/v1/gallery/getOne --query id=123
fnos-cli photos request post /api/v2/search/results \
  --json '{"filters":[],"keyword":"IMG","limit":5}' --yes
```

路径只能是 `/api/...` 或 `/p/api/...`，不能包含 origin、查询串或 fragment。查询参数使用
可重复的 `--query key=value`；请求体使用 JSON object 或 array。非 GET 请求需要交互确认
或显式传 `--yes`。

典型统计、AI 搜索和抽样预览流程见
[workflows/photos-routing.md](workflows/photos-routing.md)。
