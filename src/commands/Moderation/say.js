import {
    SlashCommandBuilder,
    PermissionFlagsBits,
    ChannelType,
    MessageFlags,
    EmbedBuilder,
} from 'discord.js';
import { successEmbed } from '../../utils/embeds.js';
import { logEvent } from '../../utils/moderation.js';
import { logger } from '../../utils/logger.js';
import { InteractionHelper } from '../../utils/interactionHelper.js';
import { replyUserError, ErrorTypes } from '../../utils/errorHandler.js';
import { sanitizeInput } from '../../utils/validation.js';

const TEXT_CHANNEL_TYPES = [
    ChannelType.GuildText,
    ChannelType.GuildAnnouncement,
];

const HEX_COLOR_REGEX = /^#?[0-9a-fA-F]{6}$/;

function resolveTargetChannel(interaction) {
    const selected = interaction.options.getChannel('channel');
    if (selected) {
        return selected;
    }

    if (!interaction.channel || !TEXT_CHANNEL_TYPES.includes(interaction.channel.type)) {
        return null;
    }

    return interaction.channel;
}

function normalizeColor(rawColor) {
    if (!rawColor) return '#2b2d31';
    const trimmed = rawColor.trim();
    if (!HEX_COLOR_REGEX.test(trimmed)) return '#2b2d31';
    return trimmed.startsWith('#') ? trimmed : `#${trimmed}`;
}

export default {
    data: new SlashCommandBuilder()
        .setName('say')
        .setDescription('Send a plain message or embed as the bot')
        .addStringOption((option) =>
            option
                .setName('message')
                .setDescription('The message or embed description (supports \\n)')
                .setRequired(true)
                .setMaxLength(4000),
        )
        .addChannelOption((option) =>
            option
                .setName('channel')
                .setDescription('Channel to send in (defaults to the current channel)')
                .addChannelTypes(...TEXT_CHANNEL_TYPES)
                .setRequired(false),
        )
        .addBooleanOption((option) =>
            option
                .setName('embed')
                .setDescription('Send inside a Discord embed (default: false)')
                .setRequired(false),
        )
        .addStringOption((option) =>
            option
                .setName('color')
                .setDescription('Embed hex color (e.g. #2b2d31 or #991b1b)')
                .setRequired(false),
        )
        .addStringOption((option) =>
            option
                .setName('title')
                .setDescription('Optional embed title')
                .setRequired(false)
                .setMaxLength(256),
        )
        .setDefaultMemberPermissions(PermissionFlagsBits.ManageMessages)
        .setDMPermission(false),
    category: 'moderation',
    abuseProtection: { maxAttempts: 8, windowMs: 60_000 },

    async execute(interaction, _config, client) {
        const deferSuccess = await InteractionHelper.safeDefer(interaction, {
            flags: MessageFlags.Ephemeral,
        });
        if (!deferSuccess) {
            logger.warn('Say interaction defer failed', {
                userId: interaction.user.id,
                guildId: interaction.guildId,
                commandName: 'say',
            });
            return;
        }

        const rawMessage = interaction.options.getString('message');
        const useEmbed = interaction.options.getBoolean('embed') ?? false;
        const maxLen = useEmbed ? 4000 : 2000;
        const sanitized = sanitizeInput(rawMessage, maxLen);

        if (!sanitized) {
            return replyUserError(interaction, {
                type: ErrorTypes.VALIDATION,
                message: 'Message cannot be empty.',
            });
        }

        const formattedMessage = sanitized.replace(/\\n/g, '\n').trim();
        if (!formattedMessage) {
            return replyUserError(interaction, {
                type: ErrorTypes.VALIDATION,
                message: 'Message cannot be empty.',
            });
        }

        const channel = resolveTargetChannel(interaction);
        if (!channel) {
            return replyUserError(interaction, {
                type: ErrorTypes.VALIDATION,
                message: 'Choose a text channel or run this command in one.',
            });
        }

        const memberPermissions = channel.permissionsFor(interaction.member);
        const botPermissions = channel.permissionsFor(interaction.guild.members.me);

        if (!memberPermissions?.has(PermissionFlagsBits.SendMessages)) {
            return replyUserError(interaction, {
                type: ErrorTypes.PERMISSION,
                message: `You do not have permission to send messages in ${channel}.`,
            });
        }

        if (!botPermissions?.has(PermissionFlagsBits.SendMessages)) {
            return replyUserError(interaction, {
                type: ErrorTypes.PERMISSION,
                message: `I do not have permission to send messages in ${channel}.`,
            });
        }

        let payload;
        if (useEmbed) {
            const title = interaction.options.getString('title')?.trim();
            const color = normalizeColor(interaction.options.getString('color'));
            const embed = new EmbedBuilder()
                .setColor(color)
                .setDescription(formattedMessage.slice(0, 4096));

            if (title) {
                embed.setTitle(title.slice(0, 256));
            }

            payload = { embeds: [embed] };
        } else {
            payload = { content: formattedMessage.slice(0, 2000) };
        }

        const sentMessage = await channel.send(payload);

        await logEvent({
            client,
            guild: interaction.guild,
            event: {
                action: useEmbed ? 'Bot Embed Sent' : 'Bot Message Sent',
                target: `${channel} (${channel.id})`,
                executor: `${interaction.user.tag} (${interaction.user.id})`,
                reason: formattedMessage.length > 200
                    ? `${formattedMessage.slice(0, 197)}...`
                    : formattedMessage,
                metadata: {
                    channelId: channel.id,
                    messageId: sentMessage.id,
                    moderatorId: interaction.user.id,
                    messageLength: formattedMessage.length,
                    isEmbed: useEmbed,
                },
            },
        });

        await InteractionHelper.safeEditReply(interaction, {
            embeds: [
                successEmbed(
                    useEmbed ? 'Embed Sent' : 'Message Sent',
                    `Posted in ${channel}. [Jump to message](${sentMessage.url})`,
                ),
            ],
            flags: MessageFlags.Ephemeral,
        });
    },
};
