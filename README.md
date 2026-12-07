# 转诊检测报告安全交换台

两个机构各自运行一套交换台，通过签名密封件和签名回执传递已签发报告。转诊操作员只在本地登记对端机构、公钥及收发许可。发送方可以取出待寄密文，接收方核验受众、来源、许可、病例范围和报告修订链后决定收取、暂存或拒绝。外部传送由宿主或操作员负责，交换台不发起网络请求。演示使用合成病例及临时密钥。

## 运行及组织

项目使用 Node.js 22.23.4、内置 SQLite 和密码模块，依赖锁文件为空依赖。

    npm test
    npm run build
    npm run demo
    npm run demo:continuation
    node bin/desk.js --help

演示启动两个独立 SQLite 账本，补充报告先抵达时接收方签发暂存回执；重开账本后接收前序，再重审补充报告并签发正式回执。发送侧核对回执后才标记送达。演示同时验证原密文重复来件及两端的审计一致性。

`npm run demo:continuation` 启动三个独立账本（实验室、原接诊旧院、改去会诊的新院，两院使用不同病例令牌），按“先办理新院迁转后补充报告并回签、再补登旧院在途首份报告回执”的顺序跑完整转诊接续：新院凭实验室签名的接续证明确认补充与旧来源同链延续、查看未纳入授权的早期材料摘要清单，全程不接触旧院病例令牌和首版正文；旧院只按原许可办理在途资料，无法取得只向新院批准的补充版本。

`desk/clinic.js` 导出 `ExchangeDesk`，以数据库路径、机构身份对象和可选毫秒时钟初始化。调用是同步的，宿主应在完成操作后调用 close。命令行可为每一机构生成单独的私有身份文件。identity-new 只向标准输出返回公开机构卡，私有文件以 0600 创建，已有文件不覆盖。正常操作用 --db 与 --identity 指定文件，JSON 请求可用文件路径或短横线读标准输入。Unix 系统上，命令行要求数据库所在目录及私有文件仅限本用户访问。

宿主或操作员必须使用另经核验的渠道交换公钥卡，并确保操作人已经过机构内部授权。库调用者负责为私钥、数据库及 SQLite 附属文件实施访问权限。两端原始报告存放在本地账本中，传输密封并不提供本地磁盘加密。文件至少包含送、收机构标识、送件标识、时间及密文长度等通信元数据。演示和测试的报告类别与内容均为合成示例。

## 许可、签发与送件

标识以 ASCII 字母或数字开始，最多 80 字符，可含字母、数字、点、下划线、连字符。时间为整数 Unix 毫秒。一次成功变更包含业务数据及其审计记录。

| 操作 | 输入和业务结果 |
|---|---|
| card、peer-add、peers | 获取本机构公钥卡，登记或查看对端。卡字段 institution、signPublic、boxPublic，分别为机构标识及两把公钥的规范 Base64 DER SPKI。重复登记同一卡可重试，异钥不能覆盖。 |
| grant-add | id、direction（in 或 out）、peer、referral、subject、purpose（consultation 或 continuity）、starts、ends、allowance（1–100）。两侧分别登记彼此机构以及一致的业务标识和用途。时间区间含起点、不含终点，最长 90 天。许可编号在同一方向内唯一。 |
| issue | report、referral、subject、expectedVersion、content。首次 expectedVersion 为 0，修订必须提供当前版本。content 含 kind（synthetic-lab-summary）、summary，以及可选 note。签发记录包含其完整规范摘要以及前序摘要。病例及转诊不能随修订换绑；转诊接续不为适配新院改名或重签任何历史版本，迁转后补充按新路线签发为新记录，旧记录永久保留。 |
| prepare | grantId、report、version、ttlMs，可选 continuation（接续标识）。检查发送授权后为一个版本创建限定有效期的密封件，消耗一次许可额度。相同许可及报告版本重复准备返回原送件身份，期限也保持原值。带 continuation 时还校验接续登记、新许可与报告范围三者一致，并把签名接续证明放入加密正文 `continuation` 字段随件交付；接续送件记录接续标识。 |
| offer | message。返回原密封件并记录取件次数。同一在途件重试不生成新密文。成功取出不表示对端收到；终态、撤回、暂停或到期时不返回密文。 |
| grant-withdraw | id、direction、reason。停止本地适用的后续授权。发送侧登记撤回及停发在一个事务中完成。 |
| continuation-add | id、direction（in 或 out）、peer、grantId、referral、subject、purpose、sourcePeer、sourceReferral、sourceReport、cutoffVersion、targetReport、starts、ends。登记一条转诊接续：把旧转诊路线（source*，旧院及其病例令牌所在路线）与新转诊路线（本行 referral/subject/grantId，新院自己的病例令牌和经确认的新许可）绑定。实验室侧（out）还核对旧路线原发送许可与截止版本前的签发链完整；新院侧（in）核对存在范围一致的本地接收许可。同一 id 与方向重复登记返回原记录，任一字段不同报 CONTINUATION_CONFLICT。接续窗口含起点不含终点、最长 90 天。 |
| continuation-issue | id（out 接续）。实验室签发或取回已签发的签名接续证明 `referral-continuation/1`。正文含接续标识、签发机构、目标路线（peer/referral/subject/purpose/grantId）、来源路线元数据（sourcePeer/sourceReferral/sourceReport/cutoffVersion）、`excluded` 早期材料清单（仅 report、version、content 摘要、signedAt，不含正文与旧病例令牌）、targetReport 补充系列及窗口；Ed25519 签名覆盖协议标识与完整规范正文。重复签发返回同一证明。 |
| continuations、continuation-detail | 前者按 direction、peer 查询接续登记及证明有无；后者按 id、direction 返回登记范围、已存证明（本机签发或对端收到）、关联许可、实验室侧早期材料摘要与接续送件索引，或新院侧收到的证明、收件回执与正式收取的补充版本。 |
| peer-disable | institution、reason。停用对端并停止尚未完结的本地送件；对端记录保留以核验历史回执。 |

发送方停发只约束本地继续取件，已在外传输中的包仍可能依接收端自身许可办理，因此随后可登记核验成功的业务回执，同时保留本地停发原因。接收方已正式收取的报告继续保留原回执和版本历史。两端的额度各自独立，接收侧仅在正式采用新的版本时扣减。

## 签名密封、接收与回执

JSON 由 exchange/wire.js 规范化，对象键按 UTF-16 字典序，数组保留顺序，标量按 Node JSON 编码。密封件版本 referral-envelope/1，外部含 header、ciphertext、tag、signature。header 含 from、to、message、issued、expires、ephemeral、nonce。临时 X25519 密钥和收件机构 X25519 公钥建立共享秘密，HKDF-SHA256 派生 AES-256-GCM 密钥，头部作为附加认证数据；发送机构以 Ed25519 签名覆盖协议标识和完整头部、密文、认证标签。协议正文包含 grantId、purpose、report；密文上限 64 KiB。签名不符或未登记者产生错误，未核验的正文不成为业务记录。密封件最长七天，到期不再应用。

receive 直接接收密封件对象。接收方使用本地许可办实际收取。前序缺失、许可尚未登记或尚未生效、报文时间前移超过五分钟时保留待重审密文并签发 DEFERRED。接收方为每对端保留至多 1000 个待重审件，第 1001 个没有待重审空间的报文得到明确拒绝。范围不符、到期、许可撤回、超额、报告冲突或对端停用有明确终局。相同发端和送件标识绑定相同密封件；改写报文不能覆写已登记收件。一份已经办理完的相同来件返回原回执。其他许可下重新寄送完全相同的已收报告得到 ALREADY_CURRENT。

retry 以 peer 和 message 重审待处理密文。必须重新判断本地许可、时间和修订依赖。缺少前序时不会越过前序提升当前报告。expire 可按 peer 和 limit 分批处理到期记录，分别返回本地停发标识和应交还对端的已签回执。

回执格式 referral-receipt/1，包含 body 与 signature。body 字段为 from、to、message、packetHash、outcome、reason 和 time，签名覆盖协议和正文。outcome 为 APPLIED、ALREADY_CURRENT、DEFERRED 或 REJECTED。ack 接收回执对象并校验签名、身份、送件摘要和是否确有取件记录。暂存回执可被正式回执接替，原终局不可改写；重复回执返回原结果，较旧的暂存回执也不能将终局退回。

## 转诊接续（患者改去另一家医院会诊）

两家医院各有自己的病例令牌时，旧转诊路线（实验室↔原接诊院，旧病例令牌，首份报告已发出且部分回执可能在路上）与新转诊路线（实验室↔新院，新病例令牌，用途 continuity）通过一条 `continuation-add` 登记的接续关系连接。登记在实验室和新院两侧分别办理，业务字段一致；新院侧登记不包含旧病例令牌，只保存来源机构、旧转诊、原报告系列和截止版本等元数据。

实验室用 `continuation-issue` 签发 `referral-continuation/1` 接续证明：它由实验室 Ed25519 签名，把新路线许可（target）与旧来源链锚定，并列出本次未授权的早期材料 `excluded`（仅标识与内容摘要，例如首版的 `report/version/digest/signedAt`）。迁转后签发的补充报告是新路线（新 referral、新 subject、`targetReport` 系列）下的新签发记录；旧签发记录不改名、不重签、不改变版本链，仍只经旧许可送往旧院。`prepare` 带 `continuation` 时，证明随密封正文 `payload.continuation` 一起交付，密封路由与签名规则不变。

新院 `receive` 按既有顺序先核验密封件、时间和自己的新接收许可（缺失/未生效仍 DEFERRED，撤回/超额/范围不符终局 REJECTED），再办理接续证明：签名与签发机构、收件目标、本地接续登记字段、接续窗口、证明指定的 targetReport/新许可与来件报告范围必须全部一致。对应原因码包括 CONTINUATION_UNREGISTERED（本地尚未登记接续，DEFERRED，登记后 retry）、CONTINUATION_SIGNATURE/CONTINUATION_FORMAT、CONTINUATION_ROUTE、CONTINUATION_MISMATCH、CONTINUATION_WINDOW、CONTINUATION_SCOPE、CONTINUATION_GRANT_SCOPE。任一不符都按普通回执流程给出 DEFERRED/REJECTED，报文不会成为合法接续，也不扣减许可额度。证明核验通过后存入新院 `continuation_certs`，补充报告仍走原有报告修订链、收取、回执与额度逻辑。

由此保证：新院可直接采用迁转后补充并看到同来源延续证据与未包含材料清单，不需要旧院先回签；新院账本与接口不出现旧院病例令牌和仅向旧院授权的首版正文（证明只带摘要）；寄给新院的密封件对旧院盒密钥不可解密且路由不符，旧许可也无法准备新路线补充（GRANT_SCOPE）。接续之后旧院只办理原许可下的在途合法资料，迟到的旧回执只更新实验室侧旧院那条送件，不改变新院已采用的报告。两院收取、回执、额度与审计各自独立，`verify` 额外核对接续登记与许可范围、证明签名和摘要、证明清单与实验室签发账本、接续送件/收件引用。完整合成过程见 `tests/continuation.test.js` 与 `npm run demo:continuation`（三个机构、两院不同令牌，顺序为先新院办理与回签、后补旧院回执）。

## 查询与校验

- outgoing 与 incoming 可按 peer 查询，可对送件筛 state 或对收件筛 deferred，limit 默认 100。
- outgoing-detail 按 message、incoming-detail 按 peer 与 message 返回状态及目前的已签回执。
- report 按 peer、report 查询已正式收取的当前版本，可指定 version 核查历史。timeline 按 referral 查询签发版本列表，添加 peer 后查看该对端的本地接收历史。
- referral 以 referral 和 peer 给出该转诊与对端相关的许可、当前报告摘要与发送状态，视图只含必要的办理索引及状态。
- audit 支持 after 和 limit 分页。verify 核对审计链、SQLite 引用、送件签名、待重审密封件、回执、报告修订链、许可额度，以及接续登记范围、接续证明签名/摘要/清单与接续收发引用。
- SQLite 使用 WAL、外键与同步提交。写事务获取写锁并验证本地办理时钟不倒退。独立单位的数据库绑定既定公钥卡。对历史数据的验证依赖本地可信存储和受保护的备份，摘要链用于查出损坏和可核查的不一致。
