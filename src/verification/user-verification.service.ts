import {
  BadRequestException,
  HttpException,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  LabelBuilder,
  MessageFlags,
  ModalBuilder,
  PermissionFlagsBits,
  TextDisplayBuilder,
  TextInputBuilder,
  TextInputStyle,
  type ButtonInteraction,
  type Guild,
  type GuildMember,
  type ModalSubmitInteraction,
  type Role,
} from 'discord.js';
import type { EnvironmentVariables } from '../config/environment.js';
import { normalizeCccd } from '../config/utils/cccd-validator.js';
import { normalizeVietnameseMobileNumber } from '../config/utils/vietnamese-phone-validator.js';
import { AuditService } from '../audit/audit.service.js';
import { PrismaService } from '../database/prisma.service.js';
import { VerificationPromptDelivery } from '../generated/prisma/client.js';

const START_BUTTON_ID = 'user-verification:start';
/** Shared button on the persistent panel; it targets whoever clicks it. */
const PANEL_BUTTON_ID = 'user-verification:panel';
const LEGACY_START_BUTTON_ID = 'email-verification:start';
const DETAILS_MODAL_ID = 'user-verification:details';
const ACCOUNT_NAME_INPUT_ID = 'account_name';
const PHONE_INPUT_ID = 'phone';
const CCCD_INPUT_ID = 'cccd';
/** Longest CCCD answer kept (users.cccd is VARCHAR(32)). */
const CCCD_MAX_LENGTH = 32;
/**
 * Shown under the CCCD field. Bots cannot draw a coloured box in a modal (the
 * yellow one is Discord's own warning), so a quote bar with a warning icon and
 * bold text makes it stand out.
 */
const CCCD_NOTE =
  '> ⚠️ **Lưu ý:** CCCD không cần chính xác, nhưng hãy **ghi nhớ số bạn nhập**. Bạn sẽ cần nó khi muốn lấy lại tài khoản.';

type VerificationInteraction = ButtonInteraction | ModalSubmitInteraction;

interface VerificationTarget {
  guildId: string;
  userId: string;
}

type MemberCheckResult = 'verified' | 'restored' | 'awaiting';

@Injectable()
export class UserVerificationService {
  private readonly logger = new Logger(UserVerificationService.name);
  private readonly handledMembers = new Set<string>();

  constructor(
    private readonly configService: ConfigService<EnvironmentVariables, true>,
    private readonly prisma: PrismaService,
    private readonly auditService: AuditService,
  ) { }

  /** Nhật ký: who, never their phone number or CCCD. */
  private audit(
    action: 'verification_submitted' | 'role_restored',
    user: { id: string; username: string },
    detail: string,
  ): void {
    this.auditService.record({
      source: 'discord',
      action,
      actor: user.username ? `${user.username} (${user.id})` : user.id,
      detail,
    });
  }

  /**
   * A new (or returning) member gets one mention in the verification channel
   * with a button bound to them. The bot never sends direct messages: bulk DMs
   * get bots flagged by Discord's anti-spam system.
   */
  async handleMemberJoin(member: GuildMember): Promise<void> {
    if (
      member.user.bot ||
      !this.isConfiguredVerificationGuild(member.guild.id)
    ) {
      return;
    }

    const memberKey = `${member.guild.id}:${member.id}`;

    if (this.handledMembers.has(memberKey)) {
      return;
    }

    this.handledMembers.add(memberKey);

    try {
      const role = await this.resolveVerifiedRole(member.guild);
      const result = await this.checkMember(member, role);

      if (result !== 'awaiting') {
        return;
      }

      if (await this.postJoinPrompt(member)) {
        await this.recordPrompt(member);
      } else {
        this.handledMembers.delete(memberKey);
      }
    } catch (error) {
      this.handledMembers.delete(memberKey);
      this.logUnexpectedError(
        `Failed to prepare verification for Discord user ${member.id} in guild ${member.guild.id}`,
        error,
      );
    }
  }

  /**
   * On startup (or when added to a guild): make sure the verification panel
   * exists and restore the role of registered members. Members are never
   * messaged individually here, so restarts cannot cause message floods;
   * unverified members use the panel in the verification channel.
   */
  async handleExistingGuildMembers(guild: Guild): Promise<void> {
    if (!this.isConfiguredVerificationGuild(guild.id)) {
      return;
    }

    try {
      await this.ensureVerificationPanel(guild);
    } catch (error) {
      this.logUnexpectedError(
        `Failed to post the verification panel in Discord guild ${guild.id}`,
        error,
      );
    }

    try {
      const role = await this.resolveVerifiedRole(guild);
      const members = await guild.members.fetch();
      const counts: Record<MemberCheckResult | 'failed', number> = {
        verified: 0,
        restored: 0,
        awaiting: 0,
        failed: 0,
      };

      for (const member of members.values()) {
        if (member.user.bot) {
          continue;
        }

        try {
          counts[await this.checkMember(member, role)] += 1;
        } catch (error) {
          counts.failed += 1;
          this.logUnexpectedError(
            `Failed to check verification for Discord user ${member.id}`,
            error,
          );
        }
      }

      this.logger.log(
        `Checked ${members.size} existing members in Discord guild ${guild.id}: ` +
        `${counts.verified} already verified, ${counts.restored} roles restored, ` +
        `${counts.awaiting} awaiting verification, ${counts.failed} failed`,
      );
    } catch (error) {
      this.logUnexpectedError(
        `Failed to check existing members in Discord guild ${guild.id}`,
        error,
      );
    }
  }

  /** Restores the role of registered members; never sends any message. */
  private async checkMember(
    member: GuildMember,
    role: Role,
  ): Promise<MemberCheckResult> {
    if (this.hasVerifiedRole(member, role)) {
      return 'verified';
    }

    const existingUser = await this.prisma.user.findUnique({
      where: {
        guildId_discordUserId: {
          guildId: member.guild.id,
          discordUserId: member.id,
        },
      },
    });

    if (existingUser) {
      await this.restoreMemberRole(member, role);
      this.audit('role_restored', member.user, 'Khi bot khởi động');
      return 'restored';
    }

    return 'awaiting';
  }

  private async recordPrompt(member: GuildMember): Promise<void> {
    const deliveredVia = VerificationPromptDelivery.CHANNEL;

    try {
      await this.prisma.verificationPrompt.upsert({
        where: {
          guildId_discordUserId: {
            guildId: member.guild.id,
            discordUserId: member.id,
          },
        },
        create: {
          guildId: member.guild.id,
          discordUserId: member.id,
          deliveredVia,
        },
        update: { deliveredVia, promptedAt: new Date() },
      });
    } catch (error) {
      // The prompt was already delivered; failing to record it must not make
      // the caller treat the whole preparation as failed.
      this.logUnexpectedError(
        `Failed to record the verification prompt for Discord user ${member.id}`,
        error,
      );
    }
  }

  private isConfiguredVerificationGuild(guildId: string): boolean {
    const configuredGuildId = this.configService.get('DISCORD_GUILD_ID', {
      infer: true,
    });

    return !configuredGuildId || guildId === configuredGuildId;
  }

  async handleInteraction(
    interaction: VerificationInteraction,
  ): Promise<boolean> {
    if (!this.isVerificationInteraction(interaction)) {
      return false;
    }

    try {
      if (interaction.isButton() && interaction.guildId) {
        // The shared panel works for everyone, while a new-member prompt is
        // restricted to the member mentioned in that prompt.
        if (interaction.customId.startsWith(`${START_BUTTON_ID}:`)) {
          const target = this.getInteractionTarget(
            interaction.customId,
            START_BUTTON_ID,
            interaction.guildId,
          );

          if (
            !target ||
            target.guildId !== interaction.guildId ||
            target.userId !== interaction.user.id
          ) {
            await this.replyUnauthorizedButton(interaction);
            return true;
          }
        }

        // Prompts posted by older versions used the shared panel ID. Distinguish
        // them from the persistent panel by their user mention.
        if (
          interaction.customId === PANEL_BUTTON_ID &&
          interaction.message.mentions.users.size > 0 &&
          !interaction.message.mentions.users.has(interaction.user.id)
        ) {
          await this.replyUnauthorizedButton(interaction);
          return true;
        }

        await this.handleSelfVerificationButton(interaction);
      } else if (interaction.isButton()) {
        // Buttons from earlier direct messages carry the recipient's IDs.
        const target = this.getInteractionTarget(
          interaction.customId,
          START_BUTTON_ID,
          null,
        );

        if (!target || target.userId !== interaction.user.id) {
          await this.replyUnauthorizedButton(interaction);
          return true;
        }

        await interaction.showModal(this.createDetailsModal(target));
      } else {
        const target = this.getInteractionTarget(
          interaction.customId,
          DETAILS_MODAL_ID,
          interaction.guildId,
        );

        if (!target || target.userId !== interaction.user.id) {
          await this.replyUnauthorizedButton(interaction);
          return true;
        }

        await this.handleDetailsSubmission(interaction, target.guildId);
      }
    } catch (error) {
      await this.respondWithError(interaction, error);
    }

    return true;
  }

  private isVerificationInteraction(
    interaction: VerificationInteraction,
  ): boolean {
    return interaction.isButton()
      ? interaction.customId === PANEL_BUTTON_ID ||
      interaction.customId === START_BUTTON_ID ||
      interaction.customId === LEGACY_START_BUTTON_ID ||
      interaction.customId.startsWith(`${START_BUTTON_ID}:`)
      : interaction.customId === DETAILS_MODAL_ID ||
      interaction.customId.startsWith(`${DETAILS_MODAL_ID}:`);
  }

  private getInteractionTarget(
    customId: string,
    baseId: string,
    fallbackGuildId: string | null,
  ): VerificationTarget | null {
    const prefix = `${baseId}:`;

    if (!customId.startsWith(prefix)) {
      return null;
    }

    const ids = customId.slice(prefix.length).split(':');

    if (ids.length === 2 && ids[0] && ids[1]) {
      return { guildId: ids[0], userId: ids[1] };
    }

    if (ids.length === 1 && ids[0] && fallbackGuildId) {
      return { guildId: fallbackGuildId, userId: ids[0] };
    }

    return null;
  }

  private async replyUnauthorizedButton(
    interaction: VerificationInteraction,
  ): Promise<void> {
    await interaction.reply({
      content: 'Bạn không có quyền nhấn nút xác thực này',
      flags: MessageFlags.Ephemeral,
    });
  }

  /** Opens the verification form for the authorized member who clicked. */
  private async handleSelfVerificationButton(
    interaction: ButtonInteraction,
  ): Promise<void> {
    if (
      !interaction.inCachedGuild() ||
      !this.isConfiguredVerificationGuild(interaction.guildId)
    ) {
      throw new BadRequestException(
        'Nút này chỉ dùng được trong máy chủ đã cấu hình xác thực.',
      );
    }

    const existingUser = await this.prisma.user.findUnique({
      where: {
        guildId_discordUserId: {
          guildId: interaction.guildId,
          discordUserId: interaction.user.id,
        },
      },
      select: { id: true },
    });

    const role = await this.resolveVerifiedRole(interaction.guild);
    const hasRole = this.hasVerifiedRole(interaction.member, role);

    if (existingUser) {
      // A registered member who lost the role (left and rejoined, or it was
      // removed) gets it back right away instead of waiting for a restart.
      if (!hasRole) {
        await this.restoreMemberRole(interaction.member, role);
        this.audit('role_restored', interaction.user, 'Khi bấm nút xác thực');
        this.logger.log(
          `Restored verified role for registered member ${interaction.user.id} after a button click`,
        );
      }

      await interaction.reply({
        content: hasRole
          ? 'Bạn đã xác thực rồi, không cần xác thực lại'
          : `Bạn đã xác thực rồi. Đã cấp lại vai trò **${role.name}** cho bạn.`,
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    if (hasRole) {
      await interaction.reply({
        content: interaction.member.roles.cache.has(role.id)
          ? `Bạn đã được xác thực và có vai trò **${role.name}** rồi.`
          : 'Bạn đã xác thực rồi, không cần xác thực lại',
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    await interaction.showModal(
      this.createDetailsModal({
        guildId: interaction.guildId,
        userId: interaction.user.id,
      }),
    );
  }

  private async fetchVerificationChannel(guild: Guild) {
    const channelId = this.configService.get('VERIFICATION_CHANNEL_ID', {
      infer: true,
    });

    if (!channelId) {
      this.logger.warn(
        'User verification prompts are disabled because VERIFICATION_CHANNEL_ID is not configured',
      );
      return null;
    }

    const channel = await guild.channels.fetch(channelId);

    if (!channel?.isTextBased() || !channel.isSendable()) {
      this.logger.error(
        `Verification channel ${channelId} is missing or is not sendable`,
      );
      return null;
    }

    return channel;
  }

  /** Posts the persistent verification panel unless it is already there. */
  private async ensureVerificationPanel(guild: Guild): Promise<void> {
    const channel = await this.fetchVerificationChannel(guild);

    if (!channel) {
      return;
    }

    const botUserId = guild.client.user.id;
    const recentMessages = await channel.messages.fetch({ limit: 100 });
    const panelExists = recentMessages.some(
      (message) =>
        message.author.id === botUserId &&
        message.components.some(
          (row) =>
            'components' in row &&
            row.components.some(
              (component) =>
                'customId' in component &&
                component.customId === PANEL_BUTTON_ID,
            ),
        ),
    );

    if (panelExists) {
      return;
    }

    await channel.send({
      content:
        '**Xác thực thành viên**\n' +
        'Bấm nút **Xác thực người dùng** bên dưới để khai báo tên tài khoản, số điện thoại và số căn cước công dân. ' +
        'Biểu mẫu chỉ hiển thị riêng cho bạn. Sau khi xác thực thành công, bạn sẽ được cấp vai trò thành viên.',
      components: [this.createVerificationButtonRow()],
      allowedMentions: { parse: [] },
    });

    this.logger.log(
      `Posted the verification panel in channel ${channel.id} of guild ${guild.id}`,
    );
  }

  /** Mentions a new member with a button restricted to that member. */
  private async postJoinPrompt(member: GuildMember): Promise<boolean> {
    const channel = await this.fetchVerificationChannel(member.guild);

    if (!channel) {
      return false;
    }

    await channel.send({
      content: `<@${member.id}>, chào mừng bạn đến **${member.guild.name}**! Vui lòng bấm nút bên dưới để xác thực thông tin cá nhân. Biểu mẫu chỉ hiển thị riêng cho bạn.`,
      components: [
        this.createVerificationButtonRow(
          `${START_BUTTON_ID}:${member.guild.id}:${member.id}`,
        ),
      ],
      allowedMentions: { users: [member.id] },
    });

    this.logger.log(
      `Posted a verification prompt for Discord user ${member.id} in channel ${channel.id}`,
    );
    return true;
  }

  private async handleDetailsSubmission(
    interaction: ModalSubmitInteraction,
    guildId: string,
  ): Promise<void> {
    const accountName = interaction.fields
      .getTextInputValue(ACCOUNT_NAME_INPUT_ID)
      .trim()
      .replace(/\s+/g, ' ');

    if (!accountName || accountName.length > 100) {
      throw new BadRequestException(
        'Tên tài khoản phải có từ 1 đến 100 ký tự.',
      );
    }

    const phone = normalizeVietnameseMobileNumber(
      interaction.fields.getTextInputValue(PHONE_INPUT_ID),
    );

    if (!phone) {
      throw new BadRequestException('Số điện thoại không hợp lệ tại Việt Nam.');
    }

    // The CCCD is required but not checked: members may type anything
    // (1–32 characters, the column size). A well-formed 12-digit number is
    // still stored without spaces.
    const cccdInput = interaction.fields
      .getTextInputValue(CCCD_INPUT_ID)
      .trim()
      .replace(/\s+/g, ' ');

    if (!cccdInput || cccdInput.length > CCCD_MAX_LENGTH) {
      throw new BadRequestException(
        `Vui lòng nhập căn cước công dân (tối đa ${CCCD_MAX_LENGTH} ký tự).`,
      );
    }

    const cccd = normalizeCccd(cccdInput) ?? cccdInput;

    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const guild =
      interaction.guild?.id === guildId
        ? interaction.guild
        : await interaction.client.guilds.fetch(guildId);

    if (!this.isConfiguredVerificationGuild(guild.id)) {
      throw new BadRequestException(
        'Máy chủ Discord này không được cấu hình để xác thực người dùng.',
      );
    }

    const member = await guild.members.fetch(interaction.user.id);
    const role = await this.resolveVerifiedRole(guild);
    await this.assertCanAssignRole(member, role);

    const previousEmail = await this.prisma.emailVerification.findUnique({
      where: {
        guildId_discordUserId: {
          guildId,
          discordUserId: interaction.user.id,
        },
      },
      select: { email: true },
    });

    await this.prisma.user.upsert({
      where: {
        guildId_discordUserId: {
          guildId,
          discordUserId: interaction.user.id,
        },
      },
      create: {
        accountName,
        phone,
        cccd,
        guildId,
        discordUserId: interaction.user.id,
        email: previousEmail?.email,
      },
      update: {
        accountName,
        phone,
        cccd,
        email: previousEmail?.email ?? undefined,
      },
    });

    if (this.hasVerifiedRole(member, role)) {
      // e.g. a promoted member submitting an old form: keep their roles as is.
      this.audit('verification_submitted', interaction.user, 'Đã có vai trò');
      await interaction.editReply('Xác thực thành công.');
      return;
    }

    await member.roles.add(role, 'User information submitted');
    this.audit(
      'verification_submitted',
      interaction.user,
      `Được cấp vai trò ${role.name}`,
    );
    await interaction.editReply(
      `Xác thực thành công. Bạn đã được cấp vai trò **${role.name}**.`,
    );
  }

  /** Role IDs that count as verified: the assigned role plus promoted ranks. */
  async getVerifiedRoleIds(guild: Guild): Promise<string[]> {
    const role = await this.resolveVerifiedRole(guild);
    const extraRoleIds = this.configService.get('EXTRA_VERIFIED_ROLE_IDS', {
      infer: true,
    });

    return [role.id, ...(extraRoleIds ?? [])];
  }

  /**
   * The assigned verified role, or any EXTRA_VERIFIED_ROLE_IDS role (such as
   * a promoted rank that replaces it), marks a member as verified.
   */
  private hasVerifiedRole(member: GuildMember, role: Role): boolean {
    const extraRoleIds = this.configService.get('EXTRA_VERIFIED_ROLE_IDS', {
      infer: true,
    });

    return [role.id, ...(extraRoleIds ?? [])].some((roleId) =>
      member.roles.cache.has(roleId),
    );
  }

  private async restoreMemberRole(
    member: GuildMember,
    role: Role,
  ): Promise<void> {
    await this.assertCanAssignRole(member, role);

    if (!member.roles.cache.has(role.id)) {
      await member.roles.add(role, 'Restored registered member role');
    }
  }

  private async resolveVerifiedRole(guild: Guild): Promise<Role> {
    const configuredRoleId = this.configService.get('VERIFIED_ROLE_ID', {
      infer: true,
    });

    if (configuredRoleId) {
      const role = await guild.roles.fetch(configuredRoleId).catch(() => null);

      if (role) {
        return role;
      }

      throw new ServiceUnavailableException(
        'Vai trò thành viên đã cấu hình không tồn tại.',
      );
    }

    const roleName = this.configService.get('VERIFIED_ROLE_NAME', {
      infer: true,
    });
    const roles = await guild.roles.fetch();
    const matches = [...roles.values()].filter(
      (role) => role.name.toLowerCase() === roleName.toLowerCase(),
    );

    if (matches.length !== 1) {
      throw new ServiceUnavailableException(
        matches.length === 0
          ? `Không tìm thấy vai trò "${roleName}". Hãy tạo vai trò hoặc cấu hình VERIFIED_ROLE_ID.`
          : `Có nhiều vai trò tên "${roleName}". Hãy cấu hình VERIFIED_ROLE_ID.`,
      );
    }

    return matches[0];
  }

  private async assertCanAssignRole(
    member: GuildMember,
    role: Role,
  ): Promise<void> {
    const botMember =
      member.guild.members.me ?? (await member.guild.members.fetchMe());

    if (!botMember.permissions.has(PermissionFlagsBits.ManageRoles)) {
      throw new ServiceUnavailableException(
        'Bot cần quyền Manage Roles để hoàn tất xác thực.',
      );
    }

    if (role.managed || role.position >= botMember.roles.highest.position) {
      throw new ServiceUnavailableException(
        'Hãy đặt vai trò của bot cao hơn vai trò thành viên trong Server Settings -> Roles.',
      );
    }
  }

  /** Creates either the shared panel button or a user-bound prompt button. */
  private createVerificationButtonRow(
    customId: string = PANEL_BUTTON_ID,
  ): ActionRowBuilder<ButtonBuilder> {
    return new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId(customId)
        .setLabel('Xác thực người dùng')
        .setStyle(ButtonStyle.Primary),
    );
  }

  private createDetailsModal(target: VerificationTarget): ModalBuilder {
    // Inputs sit in labels (the current Discord modal layout), which lets the
    // form show a note right under the CCCD field.
    const accountName = new LabelBuilder()
      .setLabel('Tên tài khoản')
      .setTextInputComponent(
        new TextInputBuilder()
          .setCustomId(ACCOUNT_NAME_INPUT_ID)
          .setPlaceholder('Nguyễn Văn A')
          .setRequired(true)
          .setMinLength(1)
          .setMaxLength(100)
          .setStyle(TextInputStyle.Short),
      );
    const phone = new LabelBuilder()
      .setLabel('Số điện thoại')
      .setTextInputComponent(
        new TextInputBuilder()
          .setCustomId(PHONE_INPUT_ID)
          .setPlaceholder('0912345678')
          .setRequired(true)
          .setMinLength(9)
          .setMaxLength(20)
          .setStyle(TextInputStyle.Short),
      );
    const cccd = new LabelBuilder()
      .setLabel('Căn cước công dân')
      .setTextInputComponent(
        new TextInputBuilder()
          .setCustomId(CCCD_INPUT_ID)
          .setPlaceholder('Nhập số CCCD của bạn')
          .setRequired(true)
          .setMinLength(1)
          .setMaxLength(CCCD_MAX_LENGTH)
          .setStyle(TextInputStyle.Short),
      );

    return new ModalBuilder()
      .setCustomId(`${DETAILS_MODAL_ID}:${target.guildId}:${target.userId}`)
      .setTitle('Xác thực người dùng')
      .addLabelComponents(accountName, phone, cccd)
      .addTextDisplayComponents(
        new TextDisplayBuilder().setContent(CCCD_NOTE),
      );
  }

  private async respondWithError(
    interaction: VerificationInteraction,
    error: unknown,
  ): Promise<void> {
    const message =
      error instanceof HttpException
        ? error.message
        : 'Không thể hoàn tất xác thực. Vui lòng thử lại.';

    if (!(error instanceof HttpException)) {
      this.logUnexpectedError('User verification failed', error);
    }

    try {
      if (interaction.deferred || interaction.replied) {
        await interaction.editReply({ content: message, components: [] });
      } else {
        await interaction.reply({
          content: message,
          flags: MessageFlags.Ephemeral,
        });
      }
    } catch (replyError) {
      this.logUnexpectedError(
        'Failed to send the verification error response',
        replyError,
      );
    }
  }

  private logUnexpectedError(message: string, error: unknown): void {
    if (error instanceof Error) {
      this.logger.error(
        `${message} (${error.name}): ${error.message}`,
        error.stack,
      );
      return;
    }

    this.logger.error(`${message} (UnknownError): ${String(error)}`);
  }
}
