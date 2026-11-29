import { SlashCommandBuilder, type RESTPostAPIChatInputApplicationCommandsJSONBody } from 'discord.js';

export function buildSlashCommands(): RESTPostAPIChatInputApplicationCommandsJSONBody[] {
  const commands = [
    new SlashCommandBuilder()
      .setName('provider')
      .setDescription('查看或切換 AI Agent Provider（Antigravity / Claude Code / Codex）')
      .addStringOption((opt) =>
        opt
          .setName('name')
          .setDescription('欲切換的 Provider')
          .addChoices(
            { name: 'Google Antigravity', value: 'antigravity' },
            { name: 'Anthropic Claude Code', value: 'claude' },
            { name: 'OpenAI Codex', value: 'codex' },
          )
          .setRequired(false),
      )
      .addBooleanOption((opt) =>
        opt.setName('global').setDescription('是否同步設為全域預設（需全域管理員）').setRequired(false),
      ),

    new SlashCommandBuilder()
      .setName('model')
      .setDescription('查看或選擇目前對話的模型與推理強度')
      .addStringOption((opt) =>
        opt.setName('name').setDescription('模型 ID').setRequired(false),
      )
      .addStringOption((opt) =>
        opt
          .setName('effort')
          .setDescription('推理強度')
          .addChoices(
            { name: 'low', value: 'low' },
            { name: 'medium', value: 'medium' },
            { name: 'high', value: 'high' },
            { name: 'xhigh', value: 'xhigh' },
            { name: 'max', value: 'max' },
          )
          .setRequired(false),
      ),

    new SlashCommandBuilder()
      .setName('status')
      .setDescription('查看系統、Provider 健康度與記憶運作狀態'),

    new SlashCommandBuilder()
      .setName('reset')
      .setDescription('重建目前對話的 Agent Session，並完整保留人格與長期記憶'),

    new SlashCommandBuilder()
      .setName('stop')
      .setDescription('停止目前頻道/私訊正在進行中的回覆生成'),

    new SlashCommandBuilder()
      .setName('memory')
      .setDescription('檢視、新增、遺忘或停用長期記憶')
      .addSubcommand((sub) =>
        sub
          .setName('show')
          .setDescription('查看目前範圍授權可見的長期記憶')
          .addIntegerOption((opt) =>
            opt.setName('limit').setDescription('顯示筆數 (1-30)').setMinValue(1).setMaxValue(30),
          ),
      )
      .addSubcommand((sub) =>
        sub
          .setName('add')
          .setDescription('明確新增一筆長期記憶')
          .addStringOption((opt) =>
            opt.setName('content').setDescription('要記住的內容（不可包含密碼或憑證）').setRequired(true),
          ),
      )
      .addSubcommand((sub) =>
        sub
          .setName('forget')
          .setDescription('刪除指定記憶並級聯清理衍生摘要與人物檔案')
          .addStringOption((opt) =>
            opt.setName('target').setDescription('記憶 ID（或前 8 碼）或關鍵字').setRequired(true),
          ),
      )
      .addSubcommand((sub) =>
        sub.setName('disable').setDescription('停用您在此範圍的個人長期記憶提取與召回'),
      )
      .addSubcommand((sub) =>
        sub.setName('enable').setDescription('重新啟用您在此範圍的個人長期記憶'),
      ),

    new SlashCommandBuilder()
      .setName('persona')
      .setDescription('檢視或管理機器人人格設定（SOUL / IDENTITY / BEHAVIOR）')
      .addSubcommand((sub) => sub.setName('show').setDescription('檢視目前人格設定'))
      .addSubcommand((sub) => sub.setName('reload').setDescription('重新載入磁碟上的人格設定檔（全域管理員）'))
      .addSubcommand((sub) =>
        sub
          .setName('set')
          .setDescription('更新指定人格設定檔（全域管理員）')
          .addStringOption((opt) =>
            opt
              .setName('file')
              .setDescription('人格設定檔')
              .addChoices(
                { name: 'SOUL.md', value: 'SOUL.md' },
                { name: 'IDENTITY.md', value: 'IDENTITY.md' },
                { name: 'BEHAVIOR.md', value: 'BEHAVIOR.md' },
              )
              .setRequired(true),
          )
          .addStringOption((opt) =>
            opt.setName('content').setDescription('新內容').setRequired(true),
          ),
      ),

    new SlashCommandBuilder()
      .setName('proactive')
      .setDescription('查看或設定本頻道的主動發言機制（預設關閉）')
      .addStringOption((opt) =>
        opt
          .setName('action')
          .setDescription('操作')
          .addChoices(
            { name: 'status', value: 'status' },
            { name: 'on', value: 'on' },
            { name: 'off', value: 'off' },
          )
          .setRequired(true),
      ),
  ];

  return commands.map((c) => c.toJSON());
}
