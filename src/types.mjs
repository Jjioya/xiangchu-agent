// @ts-check

/**
 * @typedef {Object} MediaAttachment
 * @property {'image'|'sticker'|'audio'|'file'} [kind]
 * @property {'image'|'sticker'|'audio'|'file'} [type] - 明确区分 "image"（普通照片）与 "sticker"（聊天表情包）
 * @property {string} [localPath]         - 下载到本地临时目录的路径（已知库表情包可为空）
 * @property {string} [attachmentId]      - 当前轮附件标识（供 ask_butler 或临时上传引用）
 * @property {string} [stickerId]         - 表情包库 ID
 * @property {string} [stickerName]       - 已知表情包名称（命中时零图片 Token 注入情绪提示）
 * @property {string} [meaning]           - 已知表情包情绪/含义备注
 * @property {string} [mimeType]
 * @property {string} [fileName]
 * @property {number} [size]
 * @property {string} [inboxPath]         - 持久化落盘在白名单 inbox 目录的绝对路径（供跨轮查阅）
 * @property {{ id: string, title: string, chapterCount: number, deduplicated?: boolean }} [autoIngestedBook] - 飞书/入站 .epub 自动入书架回执
 * @property {number} [durationSec]       - 入站音频时长（秒）
 * @property {number} [duration]          - 入站音频时长（秒，兼容前端/调用方字段）
 * @property {boolean} [ephemeralImage]   - true 表示仅本轮推理可见，落盘历史替换为占位符
 */

/**
 * @typedef {Object} InboundEvent
 * @property {string} eventId
 * @property {'feishu'|'webchat'|'qq'|string} channel
 * @property {string} channelChatId       - 飞书 open_id/chat_id、webchat session 或未来外部通道会话 ID
 * @property {string} userId              - 统一映射为同一用户（跨通道共享记忆与会话）
 * @property {string} text                - 文本正文
 * @property {string} [acousticNote]      - 可选客观声学观测（Phase 3 启用）
 * @property {string[]} [acousticFeatures]- 可选原始物理声学特征列表（供诊断观测与主聊参考）
 * @property {string} [rawMessageType]    - 原始消息类型（如 post / image / audio / file）
 * @property {string[]} [imageErrors]     - 图片下载或读取失败时的显式错误原因列表（防静默吞消息）
 * @property {string[]} [fileErrors]      - 文件解析或下载失败时的显式错误原因列表（防静默丢弃）
 * @property {MediaAttachment[]} [attachments]
 * @property {number} timestamp
 */

/**
 * @typedef {Object} ButlerOutputFile
 * @property {string} filePath            - 受控输出目录下的绝对路径
 * @property {string} fileName            - 展示/下载用文件名
 * @property {string} [fileId]            - WebChat 下载接口 /api/attachments/out/:id 使用的 ID
 * @property {string} [fileUrl]           - WebChat 下载 URL
 * @property {string} [mimeType]
 * @property {number} [size]
 */

/**
 * @typedef {Object} ButlerGeneratedImage
 * @property {string} path                - 受控 generated-images 目录内的绝对路径
 * @property {string} mime                - 魔数校验通过的 MIME（image/png | image/jpeg | image/webp）
 * @property {number} sizeBytes           - 文件字节数
 * @property {string} fileName            - 受控目录内的安全文件名
 * @property {string} [imageUrl]          - WebChat 鉴权读取 URL（/api/attachments/generated/:id）
 * @property {string} [prompt]            - 可选生成提示词摘要
 * @property {string} [ledgerId]          - 生图留痕账本记录 ID
 * @property {'generate'|'edit'} [mode]   - 生成模式
 */

/**
 * @typedef {Object} StagedInboundImageRef
 * @property {string} refId               - 简短可读参考图 ID（如 in_1766373324000_1）
 * @property {string} fileName            - 落盘文件名（如 in_1766373324000_1.png）
 * @property {string} mime                - 真实魔数校验后的 MIME
 * @property {number} sizeBytes           - 文件大小（字节）
 * @property {string} source              - 来源通道（feishu / webchat / generated 等）
 * @property {number} turnTs              - 进站或生成时间戳（毫秒）
 * @property {number} orderIndex          - 当轮序号（1 起）
 * @property {boolean} [isCurrentTurn]    - 是否为当轮刚进站图片
 */

/**
 * @typedef {Object} ButlerResult
 * @property {boolean} ok
 * @property {string} summary             - 简短客观结论（默认 <= 200 字）
 * @property {ButlerOutputFile[]} [outputFiles]
 * @property {ButlerGeneratedImage[]} [generatedImages]
 * @property {Array<Record<string, unknown>>} [toolCalls]
 * @property {string} [error]
 */

/**
 * @typedef {Object} OutboundAction
 * @property {'text'|'voice'|'file'|'image'|'silent'|'system'} type
 * @property {string} [text]              - 清洗掉 <think>、[voice]、[sticker]、[img] 与受控句内短标签后的干净正文
 * @property {string} [ttsInputText]      - 仅用于发往 Fish Audio /v1/tts 的原位翻译文本（绝不落库或展示）
 * @property {number} [inlineCueCount]    - 句内实际命中转换的受控短标签个数
 * @property {string} [voiceStyle]        - 从 [voice: xxx] 提取的语气提示
 * @property {number} [voiceSpeedOverride]- 从 [voice: xxx, speed=1.12] 提取的显式倍速
 * @property {'slow'|'slightly_slow'|'normal'|'slightly_fast'|'fast'} [voiceSpeedTier] - 从 [voice: xxx, 慢/快] 提取的相对语速档位
 * @property {number} [voiceSpeed]        - 实际送往 TTS 的最终语速
 * @property {'explicit'|'tier'|'style_offset'|'default'} [voiceSpeedSource] - 最终语速来源
 * @property {number} [audioDurationMs]   - 合成音频的毫秒时长（Ogg/Opus 纯 JS 解析）
 * @property {string} [requestedSticker]  - 从 [sticker: 名字] 或 [img: 名字] 提取的待匹配表情名
 * @property {string} [audioId]           - 合成后的本地音频文件名 ID（供 /api/audio/:id 使用）
 * @property {string} [audioUrl]          - WebChat 音频播放路径（如 /api/audio/:id）
 * @property {string} [audioMimeType]     - 音频 MIME 类型（如 audio/ogg）
 * @property {string} [filePath]          - 需回传给用户的文件路径（音频或受控输出文件）
 * @property {string} [fileName]
 * @property {string} [fileId]            - 受控输出文件 ID（供 /api/attachments/out/:id 使用）
 * @property {string} [fileUrl]           - WebChat 文件下载路径（如 /api/attachments/out/:id）
 * @property {string} [fileMimeType]
 * @property {ButlerOutputFile[]} [outputFiles]
 * @property {string} [imagePath]         - 白名单目录或受控生图目录命中的本地图片绝对路径
 * @property {string} [imageName]         - 图片文件名
 * @property {string} [imageUrl]          - WebChat 图片读取路径（/api/stickers/:id 或 /api/attachments/generated/:id）
 * @property {string} [imageMimeType]
 * @property {boolean} [isSticker]        - 是否作为紧凑表情包气泡渲染
 * @property {boolean} [isGeneratedImage] - 是否为后台按需生成的普通图片（绝不走表情包白名单）
 * @property {'image'|'sticker'} [mediaKind] - 显式区分普通图片与表情包
 * @property {boolean} [visualAttached]   - 当轮生成/编辑图片后是否已向主聊附带一次性目视回看画面
 * @property {ButlerGeneratedImage[]} [generatedImages] - 本轮受控生成图片清单（多张支持）
 * @property {Array<{ ledgerId?: string, fileName: string, channel: string, status: 'sent'|'failed'|'blocked'|'skipped', reason?: string }>} [generatedImageReceipts] - 生成图出站回执
 * @property {string} [stickerId]         - 命中的白名单表情包 ID
 * @property {string} [stickerName]       - 命中的白名单表情包名称
 * @property {{ requested: string, matched: boolean, delivered: boolean, stickerId?: string, stickerName?: string, reason?: string }} [stickerReceipt] - 表情包白名单核验与发送回执
 * @property {boolean} [degradedFromVoice]- Fish Audio TTS 合成失败降级为纯文本标记
 * @property {string} [degradeReason]     - 降级原因说明（供诚实状态感知）
 */

/**
 * Depth-2 注入负载（role="system"，精确插在 messages[messages.length - 2] 之前）
 * @typedef {Object} Depth2Payload
 * @property {string} [currentDateTime]   - 当前本地日期、星期与时间锚点（防止模型误判日期）
 * @property {string} [currentActivity]   - 此刻状态（1行）
 * @property {string[]} [openLoops]       - 最多 3 条明确约定的未闭环事项
 * @property {string[]} [recalledMemories]- 最多 2 条 xiangchu-mem 只读召回原文片段
 * @property {Array<string | { content: string, kind?: 'agreement'|'cooldown'|string, replacement?: string }>} [verbalHabits] - 最多 2 条带时间感的近期口头约定或手动口癖退热项
 * @property {string[]} [fragments]       - 未过期的内心碎片（3天 TTL，轻背景）
 * @property {string[]} [lingeringNotes]  - 处于可自然带一嘴状态的惦记事项（未超提及上限且未在冷却期）
 * @property {string[]} [milestones]      - 仅前一天或当天的生活里程碑轻提示（1行）
 * @property {string} [ambientTimeHint]   - 晚间环境时间软提示（严禁强制 [voice: 轻声]）
 * @property {string[]} [availableStickers] - 当前可用表情包名称清单（非空注入清单，空数组注入无可用表情包提示）
 * @property {string[]} [honestNotices]   - 系统能力降级/不可用时的诚实报错提示
 * @property {string[]} [deliveryReceipts]- 上一轮表情包等富媒体发送回执
 * @property {string} [selfPulse]         - 极简自身作息与家里状态脉搏（约 50~90 字）
 * @property {string} [memoryOverview]    - 极简长期记忆库总览脉搏（如：共 14 条（12-09 有更新），严禁挂标题或私事细节）
 * @property {string[]} [lorebookHints]   - 轻量世界书（lorebook.json）命中的极简场景暗语短行（不污染 Prefix Cache）
 * @property {string} [butlerHint]        - 可选隐性提示
 */

/**
 * @typedef {Object} ChannelAdapter
 * @property {'feishu'|'webchat'} name
 * @property {(onEvent: (ev: InboundEvent) => Promise<void>) => Promise<void>} start
 * @property {(chatId: string, action: OutboundAction) => Promise<void>} send
 * @property {() => Promise<void>} stop
 */

/**
 * @typedef {Object} ImageGenModelConfig
 * @property {boolean} [enabled]
 * @property {'openai-compatible'|string} [provider]
 * @property {string} [baseUrl]
 * @property {string} [apiKey]
 * @property {string} [model]
 * @property {string} [size]
 * @property {'auto'|'low'|'medium'|'high'|string} [quality]
 * @property {'png'|'jpeg'|'webp'|string} [outputFormat]
 * @property {number|null} [outputCompression]
 * @property {number} [timeoutMs]
 * @property {string} [outputDir]
 * @property {string} [inboundRefDir]
 * @property {number} [inboundRefTtlHours]
 * @property {number} [inboundRefMaxCount]
 * @property {string[]} [referenceDirs]
 * @property {boolean} [visualSelfReview] - 是否将刚生成的受控成图作为当轮一次性 ephemeralImage 回传给主聊目视核对（默认 true）
 */

/**
 * @typedef {Object} ModelProfile
 * @property {'openai-compatible'} provider
 * @property {string} baseUrl
 * @property {string} apiKey
 * @property {string} model
 * @property {number} [temperature]
 * @property {boolean} [stripHistoryThinking]
 */

/**
 * @typedef {Object} RolloverConfig
 * @property {number} softPromptTokens
 * @property {number} idleMinutesAfterSoft
 * @property {number} hardTurnCap
 * @property {number} longGapHours
 * @property {number} tailTurnsKeep
 */

/**
 * @typedef {Object} DepthInjectionConfig
 * @property {number} positionFromEnd
 * @property {'system'} role
 * @property {number} maxMemories
 * @property {number} [maxMemoryChars]
 * @property {number} maxOpenLoops
 * @property {number} openLoopTtlDays
 * @property {number} maxVerbalHabits
 * @property {number} verbalHabitTtlDays
 * @property {number} [maxLingeringNotes]
 * @property {number} [lingeringNoteTtlDays]
 * @property {number} [maxStickers]
 */

/**
 * @typedef {Object} FishTtsConfig
 * @property {string} [baseUrl]
 * @property {string} [apiKey]
 * @property {string} [model]
 * @property {string} [referenceId]
 * @property {number|string} [speed]
 * @property {boolean} [dynamicSpeedEnabled]
 * @property {boolean} [styleOffsetEnabled]
 * @property {number} [minSpeed]
 * @property {number} [maxSpeed]
 * @property {string} [format]
 * @property {number} [timeoutMs]
 * @property {string} [fallbackStyleTag]
 * @property {Record<string, string>} [styleMap]
 */

/**
 * @typedef {Object} SenseVoiceConfig
 * @property {string} [url]
 * @property {string} [lang]
 * @property {number} [timeoutMs]
 * @property {number} [maxAudioBytes]
 */

/**
 * @typedef {Object} AudioConfig
 * @property {boolean} inboundSttEnabled
 * @property {string} unsupportedFallbackText
 * @property {boolean} outboundTtsEnabled
 * @property {number} [audioTtlDays]
 * @property {string[]} [sttHotwords]
 * @property {Record<string, string>} [sttHomophoneMap]
 * @property {SenseVoiceConfig} [senseVoice]
 * @property {FishTtsConfig} [fishTts]
 */

/**
 * @typedef {Object} WakeLoopConfig
 * @property {boolean} [enabled]
 * @property {string} [primaryChannel]
 * @property {'chat'|'worker'} [modelProfile]
 * @property {number} [recentChatTurns]
 * @property {number} [maxToolRounds]
 * @property {number} [minIntervalMinutes]
 * @property {number} [maxIntervalMinutes]
 * @property {number} [activeChatSkipMinutes]
 * @property {number} [collisionRescheduleMinMinutes]
 * @property {number} [collisionRescheduleMaxMinutes]
 * @property {number} [cooldownMinutes]
 * @property {number} [cooldownMinMinutes]
 * @property {number} [cooldownMaxMinutes]
 * @property {number} [temperature]
 * @property {boolean} [quietHoursRespectSelfSchedule]
 * @property {number} [importantYieldWindowMinutes]
 * @property {boolean} [importantBypassLimits]
 * @property {number} [importantCollisionTimeoutMs]
 * @property {number} [maxProactivePerDay]
 * @property {number} [dailyProactiveCap]
 * @property {number} [quietStartHour]
 * @property {number} [quietEndHour]
 * @property {number} [quietWakeMinute]
 * @property {string} [timezone]
 * @property {number} [lateNightHintStartHour]
 * @property {number} [lateNightHintStartMinute]
 * @property {number} [watchdogGraceMinutes]
 * @property {number} [fragmentTtlDays]
 * @property {number} [maxOpenLoops]
 * @property {number} [maxInjectedFragments]
 * @property {number} [pollIntervalMs]
 */

/**
 * @typedef {Object} McpServerConfig
 * @property {string} name
 * @property {'stdio'|'http'} transport
 * @property {string} [command]
 * @property {string[]} [args]
 * @property {Record<string, string>} [env]
 * @property {string} [url]
 * @property {Record<string, string>} [headers]
 * @property {string[]} [allowedTools]
 * @property {number} [timeoutMs]
 */

/**
 * @typedef {Object} ButlerConfig
 * @property {boolean} [enabled]
 * @property {number} [maxSummaryChars]
 * @property {number} [visionMaxSummaryChars]
 * @property {number} [longDocMaxSummaryChars]
 * @property {number} [maxSteps]
 * @property {number} [timeoutMs]
 * @property {number} [visionTimeoutMs]
 * @property {number} [longDocTimeoutMs]
 * @property {number} [chunkSizeChars]
 * @property {number} [maxChunks]
 * @property {number} [chunkTimeoutMs]
 * @property {number} [reduceTimeoutMs]
 * @property {number} [maxFileBytes]
 * @property {number} [archiveMaxScanBytes]
 * @property {string[]} [allowedReadDirs]
 * @property {string} [inboxDir]
 * @property {string} [outputDir]
 * @property {number} [outputTtlDays]
 * @property {McpServerConfig[]} [mcpServers]
 */

/**
 * @typedef {Object} ImagesConfig
 * @property {string} [whitelistDir]
 */

/**
 * @typedef {Object} StickersConfig
 * @property {string} [dir]
 * @property {number} [maxBytes]
 */

/**
 * @typedef {Object} SessionConfig
 * @property {boolean} [unifiedConversation] - 飞书与 WebChat 共享同一条活跃主会话时间线（默认 true）
 * @property {string} [primaryChannel]       - 当 unifiedConversation=false 时指定主通道（如 "feishu" 或 "webchat"）
 */

/**
 * @typedef {Object} BooksConfig
 * @property {string} [uploadDir]
 * @property {string} [externalDir]       - 只读外部书库目录（不复制原文件）
 * @property {number} [maxBookBytes]
 */

/**
 * @typedef {Object} PrivateWorkspaceConfig
 * @property {boolean} [sharedWorkspaceReadOnly] - 并行试跑保护锁（默认 true，严禁写入本子、日记、presence.json；正式切换后改 false）
 * @property {string} [dir]               - 私有三件套根目录（兼容旧配置，严禁主聊自动注入、严禁外发或上传至任何外部连接平台/通道）
 * @property {{ notebook?: string, scrapbook?: string, diary?: string }} [subdirs]
 * @property {string} [personaCorePath]
 * @property {string} [diaryDir]
 * @property {string} [legacyLingeringNotesPath]
 * @property {string} [notebookPath]
 * @property {string} [scrapbookPath]
 * @property {string} [scrapbookAttachmentsDir]
 * @property {string} [presencePath]
 * @property {string} [booksDir]
 * @property {string} [readingScriptsDir]
 * @property {string} [readingMaterialsPath]
 * @property {string} [photosDir]
 */

/**
 * @typedef {Object} RuntimeMemoryConfig
 * @property {'embedded'|'socket'|'disabled'} [backend]
 * @property {string} [dbPath]
 * @property {'ndjson'|'http'} [protocol]
 * @property {string} [socketPath]
 * @property {string} [tokenFile]
 * @property {string} [clientId]
 * @property {number} [timeoutMs]
 * @property {string} [recallPath]
 * @property {number} [budgetTokens]
 * @property {number} [limit]
 * @property {number} [minRecallScore]
 * @property {number} [maxRecallKeywords]
 */

/**
 * @typedef {Object} BrowserConfig
 * @property {boolean} [enabled]
 * @property {string} [cdpUrl]
 * @property {boolean} [allowPrivateHosts]
 * @property {boolean} [allowInteract]
 * @property {number} [minInteractIntervalMs]
 * @property {number} [maxScrollRepeats]
 * @property {number} [maxPageChars]
 * @property {number} [actionTimeoutMs]
 * @property {string[]} [authNoticeDomains]
 * @property {string} [noVncUrl]
 */

/**
 * @typedef {Object} NcmConfig
 * @property {boolean} [enabled]
 * @property {string} [apiBase]
 * @property {string|number} [targetPlaylistId]
 * @property {string} [cookie]
 * @property {string} [envFile]
 * @property {string} [recommendedStorePath]
 * @property {number} [timeoutMs]
 */

/**
 * @typedef {Object} FeishuRuntimeConfig
 * @property {string} [defaultChatId]     - 可选默认飞书会话 chat_id（未持久认领前作为主动推送兜底）
 */

/**
 * @typedef {{ status: 'sent'|'skipped'|'failed', reason?: string }} ChannelDeliveryReceipt
 */

/**
 * @typedef {{ webchat?: ChannelDeliveryReceipt, feishu?: ChannelDeliveryReceipt }} ProactiveDeliveryChannels
 */

/**
 * @typedef {{ delivered: boolean, channels: ProactiveDeliveryChannels }} ProactiveDeliveryReport
 */

/**
 * @typedef {Object} RuntimeConfig
 * @property {{ chat: ModelProfile, worker?: ModelProfile, imageGen?: ImageGenModelConfig }} models
 * @property {RuntimeMemoryConfig} [memory]
 * @property {SessionConfig} [session]
 * @property {RolloverConfig} rollover
 * @property {DepthInjectionConfig} depthInjection
 * @property {AudioConfig} audio
 * @property {WakeLoopConfig} [wakeLoop]
 * @property {FeishuRuntimeConfig} [feishu]
 * @property {ButlerConfig} [butler]
 * @property {BooksConfig} [books]
 * @property {PrivateWorkspaceConfig} [privateWorkspace]
 * @property {ImagesConfig} [images]
 * @property {StickersConfig} [stickers]
 * @property {BrowserConfig} [browser]
 * @property {NcmConfig} [ncm]
 */

/**
 * @typedef {Object} MemoryReadOnlyConfig
 * @property {'read_only'} mode
 * @property {'embedded'|'socket'|'disabled'} [backend]
 * @property {string} [dbPath]
 * @property {'ndjson'|'http'} [protocol]
 * @property {string} [clientId]
 * @property {string} socketPath
 * @property {string} tokenFile
 * @property {string} owner
 * @property {string} namespace
 * @property {string} persona
 * @property {number} [timeoutMs]
 * @property {string} [recallPath]
 * @property {number} [budgetTokens]
 * @property {number} [limit]
 * @property {number} [minRecallScore]
 * @property {number} [maxRecallKeywords]
 */

/**
 * @typedef {Object} StaticConfig
 * @property {string} agentId
 * @property {string} userId
 * @property {{ dbPath: string, runtimeConfigPath: string, audioDir?: string }} storage
 * @property {{ coreMdPath: string, fallbackCoreMdPath?: string, hostManualPath: string, fewShotPath: string }} persona
 * @property {{
 *   feishu: {
 *     enabled: boolean,
 *     appId: string,
 *     appSecret: string,
 *     verificationToken?: string,
 *     encryptKey?: string,
 *     connectionMode: 'websocket'|'webhook',
 *     webhookHost?: string,
 *     webhookPort?: number,
 *     defaultChatId?: string,
 *     eventDedupTtlHours: number
 *   },
 *   webchat: {
 *     enabled: boolean,
 *     host: string,
 *     port: number,
 *     tokenFile: string,
 *     deviceTokensFile?: string
 *   }
 * }} channels
 * @property {{ memory: MemoryReadOnlyConfig }} ecosystem
 */

/**
 * @typedef {Object} SessionRecord
 * @property {string} session_id
 * @property {string} user_id
 * @property {'active'|'pending_seal'|'sealed'} status
 * @property {number} turn_count
 * @property {number} last_prompt_tokens
 * @property {number} last_message_at
 * @property {number} created_at
 */

/**
 * @typedef {Object} MessageRecord
 * @property {number} [id]
 * @property {string} session_id
 * @property {'user'|'assistant'} role
 * @property {string} content
 * @property {number} created_at
 * @property {string | null} [event_id]
 */

/**
 * @typedef {Object} ProcessedEventRecord
 * @property {string} event_id
 * @property {string} channel
 * @property {'processing'|'done'|'dead'} status
 * @property {number} attempts
 * @property {number} received_at
 * @property {number} updated_at
 * @property {string | null} [payload_json]
 */

/**
 * @typedef {Object} OpenLoopRecord
 * @property {string} id
 * @property {string} summary
 * @property {'open'|'closed'|'expired'} status
 * @property {string|null} close_reason
 * @property {number} created_at
 * @property {number} expires_at
 */

/**
 * @typedef {Object} VerbalHabitRecord
 * @property {string} id
 * @property {string} content
 * @property {'agreement'|'cooldown'|string} [kind]
 * @property {'extractor'|'manual'|string} [source]
 * @property {string} [replacement]
 * @property {number} created_at
 * @property {number} expires_at
 */

/**
 * @typedef {Object} MemoryCandidateRecord
 * @property {string} id
 * @property {string} dedup_key
 * @property {string} kind
 * @property {string} summary
 * @property {string} source_quote
 * @property {string} reason
 * @property {'pending'|'approved'|'rejected'} status
 * @property {number} created_at
 * @property {number|null} reviewed_at
 */

/**
 * @typedef {{ type: 'text', text: string } | { type: 'image_url', image_url: { url: string } }} PromptContentPart
 */

/**
 * @typedef {Object} EphemeralImageInput
 * @property {string} dataUrl             - base64 data URL（仅用于当轮多模态推理，严禁落盘）
 * @property {string} [mimeType]
 * @property {boolean} [isSticker]        - true 表示聊天表情包，需强制注入防“看图说话”语义围栏
 * @property {string} [refId]             - 受控暂存参考图 ID（非表情包当轮编号标注用，绝不落库 base64）
 * @property {number} [refIndex]          - 当轮参考图序号（1 起）
 */

/**
 * @typedef {Object} LlmToolDefinition
 * @property {'function'} type
 * @property {{
 *   name: string,
 *   description: string,
 *   parameters: Record<string, unknown>
 * }} function
 */

/**
 * @typedef {Object} LlmToolCall
 * @property {string} id
 * @property {'function'} type
 * @property {{
 *   name: string,
 *   arguments: string
 * }} function
 */

/**
 * @typedef {Object} PromptMessage
 * @property {'system'|'user'|'assistant'|'tool'} role
 * @property {string | PromptContentPart[] | null} content
 * @property {LlmToolCall[]} [tool_calls]
 * @property {string} [tool_call_id]
 * @property {string} [name]
 */

/**
 * @typedef {Object} LlmUsage
 * @property {number} prompt_tokens
 * @property {number} [completion_tokens]
 * @property {number} [total_tokens]
 */

/**
 * @typedef {Object} LlmCompletionResult
 * @property {string} content
 * @property {LlmUsage|null} usage
 * @property {string} [model]
 * @property {LlmToolCall[]} [toolCalls]
 */

/**
 * @typedef {Object} FragmentRecord
 * @property {string} id
 * @property {string} content
 * @property {number} created_at
 * @property {number} expires_at
 */

/**
 * @typedef {Object} WakeStateRecord
 * @property {string} user_id
 * @property {string} activity
 * @property {number} last_wake_at
 * @property {number} next_wake_at
 * @property {number} last_msg_at
 * @property {number} sleep_lock_until
 * @property {number} watchdog_missed_count
 * @property {number} watchdog_last_alert_at
 * @property {string} proactive_date
 * @property {number} proactive_count_today
 * @property {boolean} last_proactive_unread
 * @property {string} [last_action]
 * @property {string} [last_reason]
 * @property {number} updated_at
 */

/**
 * @typedef {Object} PresenceStateRecord
 * @property {string} user_id
 * @property {string} activity
 * @property {string} detail
 * @property {string} source
 * @property {number} updated_at
 */

/**
 * @typedef {Object} LingeringNoteRecord
 * @property {string} id
 * @property {string} content
 * @property {'active'|'archived'|'resolved'} status
 * @property {number} mentioned_count
 * @property {number} last_mentioned_at
 * @property {number} created_at
 * @property {number} expires_at
 */

/**
 * @typedef {Object} MilestoneRecord
 * @property {string} id
 * @property {string} title
 * @property {number} month
 * @property {number} day
 * @property {number | null} year
 * @property {boolean} recurring
 * @property {string} note
 * @property {number} created_at
 */

/**
 * @typedef {Object} BookRecord
 * @property {string} id
 * @property {string} sha256
 * @property {string} title
 * @property {string} author
 * @property {'epub'|'txt'} format
 * @property {'upload'|'external'} source_type
 * @property {string} file_path
 * @property {number} file_size
 * @property {number} chapter_count
 * @property {number} paragraph_count
 * @property {number} created_at
 */

/**
 * @typedef {Object} BookChapterRecord
 * @property {number} [id]
 * @property {string} book_id
 * @property {number} chapter_index
 * @property {string} title
 * @property {number} paragraph_count
 */

/**
 * @typedef {Object} BookParagraphRecord
 * @property {number} [id]
 * @property {string} book_id
 * @property {number} chapter_index
 * @property {number} paragraph_index
 * @property {string} content
 */

/**
 * @typedef {Object} BookBookmarkRecord
 * @property {string} book_id
 * @property {number} chapter_index
 * @property {number} paragraph_index
 * @property {number} updated_at
 */

/**
 * @typedef {Object} MaterialStashRecord
 * @property {string} id
 * @property {string} week_key
 * @property {string[]} keywords
 * @property {string[]} raw_fragments
 * @property {string} note_file_path
 * @property {number} created_at
 * @property {number} updated_at
 */

/**
 * @typedef {Object} TimeMachineHit
 * @property {number} id
 * @property {string} session_id
 * @property {'user'|'assistant'} role
 * @property {string} content
 * @property {number} created_at
 */

/**
 * @typedef {Object} FewShotPair
 * @property {string} user
 * @property {string} assistant
 */

export {};
