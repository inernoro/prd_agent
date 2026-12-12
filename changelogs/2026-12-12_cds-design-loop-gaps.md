| fix | cds | 设计交接检查在 CDS 重启后自动补跑：最新版发布满十分钟仍无回执时，读取即重新排队，不用人再点「运行检查」 |
| fix | cds | 临时区评论与想法同走隐私判据，带凭据或真实邮箱的评论被拒 |
| fix | cds | 临时稿转正只往前走：关联了稿件就只能转进它，重复登记只接受同一稿件更新的版本 |
| fix | cds | 作品展示链接指向已收起的作品或不存在的一稿时写明现在放的是哪一份，不再静默换成别的作品 |
| fix | cds | 控制权报错提示改为实际存在的 `cdscli design control-accept` 命令 |
| fix | cds-skill | `release.mjs register` 如实输出交接状态和缺真实模型的内容（`modelGaps`、`implementable`），不再把缺模型写成通过 |
| feat | cds-skill | `release.mjs scratch` 支持 `--module`、`--design-key`，已有临时稿只在归属变化时改 |
| test | cds | 技能包逐字节一致的守卫补上 design-preview-contract.json |
| docs | cds | 《设计》闭环文档改为已实现，补充重启补跑与已知缺口清单 |
