import type { CatalogEntry, ConnectorActionPolicy } from './types';

// https://docs.atomicmail.ai/mcp-remote — keep generic JMAP and preset execution out of the mail tools.
const send: ConnectorActionPolicy = {
  risk: 'H', confirmation: 'fresh', sensitive_operation: 'external_communication',
  max_batch_size: 1, oauth_scopes: ['mail.send'],
};
const policies: Record<string, ConnectorActionPolicy> = {
  read_inbox: { risk: 'R', confirmation: 'none', max_batch_size: 50 },
  search_messages: { risk: 'R', confirmation: 'none', max_batch_size: 1 },
  read_message: { risk: 'R', confirmation: 'none', max_batch_size: 1 },
  send_email: send,
  reply_to_message: send,
};

export const ATOMIC_MAIL_ENTRY: CatalogEntry = {
  id: 'atomicmail',
  display_name: 'Atomic Mail',
  icon_svg: '<svg viewBox="0 0 936 1028" fill="none" xmlns="http://www.w3.org/2000/svg"><path d="M461.392 2.04585C720.78 -1.55665 932.248 207.605 932.248 466.224V470.148C930.592 668.432 690.474 765.529 550.714 625.773L467.992 543.061L312.326 698.721L242.867 629.264L381.303 490.833L200.353 415.87L237.957 325.125L418.821 400.06V204.193H517.049V400.081L697.977 325.125L735.573 415.87L554.666 490.819L620.166 556.323C698.74 634.896 832.95 579.914 834.021 469.51V466.238C834.021 262.339 667.305 97.4152 462.755 100.256C265.754 102.993 104.41 263.734 101.675 460.728C99.8331 593.33 168.848 706.588 272.933 772.277C346.708 814.612 454.918 808.318 493.123 884.312C501.957 901.883 510.292 927.57 510.292 955.229C510.422 975.363 510.292 999.594 510.292 1026H410.738C410.738 994.931 410.954 988.489 410.738 955.229C410.522 921.969 384.516 915.504 354.149 905.933C310.497 892.176 264.735 886.542 222.255 860.329C88.1312 777.565 1.4404 629.451 3.7989 459.625C7.27276 209.449 211.209 5.52015 461.392 2.04585Z" fill="#23C2EE"/></svg>',
  category: 'communication',
  description_en: 'Search your inbox and read email. With send access, send messages and reply in the same thread.',
  description_zh: '搜索收件箱并阅读邮件。授权发送后，还可以发邮件和在原会话中回复。',
  description_es: 'Busca y lee correos en tu bandeja de entrada. Con permiso de envío, envía mensajes y responde en el mismo hilo.',
  description_fr: 'Recherchez et lisez vos e-mails. Avec l’autorisation d’envoi, envoyez un message ou répondez dans le même fil.',
  description_ko: '받은편지함에서 이메일을 검색하고 읽습니다. 발송 권한이 있으면 메일을 보내거나 같은 대화에서 답장할 수 있습니다.',
  description_de: 'Durchsuche deinen Posteingang und lies E-Mails. Mit Sendeberechtigung kannst du Nachrichten senden und im selben Verlauf antworten.',
  description_ru: 'Ищите и читайте письма во входящих. С правом на отправку можно писать новые письма и отвечать в той же цепочке.',
  description_it: 'Cerca e leggi le email in arrivo. Con il permesso di invio, puoi scrivere nuovi messaggi e rispondere nella stessa conversazione.',
  description_ja: '受信トレイでメールを検索して読みます。送信を許可すると、新規メールの送信や同じスレッドでの返信もできます。',
  description_pt: 'Pesquise e leia e-mails na caixa de entrada. Com permissão de envio, envie mensagens e responda na mesma conversa.',
  auth_mode: 'mcp_dcr',
  required_oauth_scopes: ['mail.read'],
  transport_template: {
    kind: 'streamable-http',
    url: 'https://mcp.atomicmail.ai/mcp',
    oauth_header_key: 'Authorization',
  },
  allowed_tools: Object.keys(policies),
  tool_policies: policies,
};
