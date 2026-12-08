# 构件材料交班台

值班员可以按来源归档构件作业证据，检查本班哪些构件已齐备，哪些仍须补件、解开冲突或人工复核。自带登记和全部样例均为合成数据。系统在本机运行，不能用于判断真实工程是否安全。

```sh
npm ci
npm test
npm run build
npm run acceptance
npm start
```

服务监听本机 4170，可用 `--port`、`--registry`、`--archive` 指定端口、登记和归档目录。下列请求沿用服务默认地址。

```sh
curl --data-binary @fixtures/field.csv -H 'Content-Type: text/csv' http://127.0.0.1:4170/imports/field
curl --data-binary @fixtures/desk.csv -H 'Content-Type: text/csv' http://127.0.0.1:4170/imports/desk
curl http://127.0.0.1:4170/shifts/day
curl http://127.0.0.1:4170/shifts/day/desk
npm run inspect -- --source field --file fixtures/field.csv --widths 1,127,4096
```

## 读交班结果和原文

输入是带标题行的 UTF-8 CSV，以 CRLF 分隔记录。引号里的字段允许逗号、CRLF 以及用两个引号转义的引号。原文坐标是从零起算的半开字节区间。字段与角色按登记匹配，符合格式但未获权限的记录可查拒绝原因。格式错误使整包进入隔离，已扫描部分只供追查。相同来源与摘要的再次上传返回原登记。

以 POST 返回的来源和 digest 请求 `/imports/{source}/{digest}/rows`。可用 `after` 与 `limit` 续查，再从 `/imports/{source}/{digest}/raw/{index}` 取得该条原始字节。传入 `start` 和 `end` 可检查预期边界。`/verify` 在归档原件完整、登记一致、不同分块复算索引一致时返回通过。

完整交班要求吊装登记、状态观察、对位检查、焊后复核各有一份符合登记的材料，时间严格递增。同一编号不同内容、同一工序多笔不同记录、人工暂扣或顺序错误均需进一步复核。`/desk` 按构件列处理任务，可用 `limit`、`after` 和 `status` 继续查询。

## 领取、撤回与交付收据

同一作业包要等现场份（吊装登记、状态观察）与复核台份（对位检查、焊后复核）都交到对应渠道，才允许下一班领取；只有单份时构件保持 `collecting`，仅在内部视图中列出并说明缺哪一份。覆盖全工序的复制来源只提供副本，不能单独凑齐两份。

- `GET /handovers/{shift}/packages`：按构件列出 `collecting` / `ready` / `claimed` 状态、两半套覆盖情况、未齐原因和可固定的原件组。
- `POST /handovers/{shift}/packages/{component}/claims`：成套后领取。每道工序按确定规则固定一个物理原件（优先对应渠道，再按来源、摘要、行序取第一个），领取方凭这组原件核查。
- `POST /handovers/{shift}/packages/{component}/withdrawal`：撤回尚未成交付的领取，撤回后作业包回到 `ready`，可补发新的领取。
- `GET /handovers/{shift}/claims/{claimId}`：查询单次领取及其撤回状态。
- `GET /handovers/{shift}/receipts?after=&limit=`：按实际认可顺序分页复核收据哈希链。

所有变更都必须带 `X-Request-Key`（1 到 64 位字母数字、下划线或短横）。相同编号的重试返回原始收据，不重复占用或释放归档件；不同编号的取消、补发、重试无论分块如何到达，都在串行锁下取得唯一认可序号。收据是只追加的哈希链（`chain.prev`、`chain.digest`），重启后重放重建领取状态，链损坏时拒绝继续写入。归档原件本身不可变：撤回一张单据不会删除仍被其他单据引用的材料，已领取单据固定的原件始终可以逐字节复查。
