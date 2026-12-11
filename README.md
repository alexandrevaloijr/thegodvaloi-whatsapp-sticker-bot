# TheGodValoi WhatsApp Sticker Bot

Bot de WhatsApp em Node.js que cria stickers animados a partir de vídeos solicitados com `!s`. O projeto usa Baileys para a ligação ao WhatsApp, FFmpeg para processar mídia e Express para o dashboard administrativo local.

## Funcionalidades

- Criação de stickers animados a partir de vídeos de até 10 segundos.
- Geração somente quando `!s` acompanha um vídeo na legenda ou é enviado ao responder a um vídeo já enviado.
- Envia instruções na primeira mensagem do usuário a cada dia; depois, mensagens sem `sticker` ou um comando reconhecido são ignoradas.
- Explica como criar stickers no primeiro atendimento diário. A oferta da subscrição só aparece quando o utilizador atingiu o limite diário, em conversa privada e após testar o bot. Não envia publicidade em grupos.
- Metadados do pacote do sticker exibem o contacto para gerar stickers com áudio.
- Validação de pagamentos recebidos por SMS via M-Pesa/e-Mola, com resgate por ID e 7 dias de criação ilimitada.
- Pagamentos acima do preço semanal ativam uma semana e guardam o excedente como saldo para renovações futuras. O saldo aparece no dashboard e é consumido automaticamente quando a subscrição expira.
- Tentativa de envio como sound sticker em uma única mensagem. O protocolo usado não é documentado pelo WhatsApp; se o upload ou o envio falhar, o bot registra o erro e tenta enviar um sticker normal.
- Enquadramento configurável por usuário com `!r 1:1`, `!r 9:16`, `!r 16:9`, `!r 4:3` ou `!r 3:4`. O conteúdo é ampliado e cortado para preencher a área escolhida; o canvas final do sticker continua sendo 512×512.
- Limite padrão de três criações por usuário por dia, com ajustes individuais no dashboard.
- Bloqueio e suspensão temporária de usuários, com notificações pelo WhatsApp.
- Proteção contra flood: outro vídeo enviado enquanto uma solicitação anterior está na fila ou em processamento é recusado; o usuário deve aguardar o sticker anterior.
- Dashboard administrativo protegido por senha e disponível apenas em `localhost`.
- Página do dashboard dedicada a subscrições, pagamentos, saldos de renovação e comprovativos em verificação.

## Requisitos

- Node.js e npm.
- FFmpeg e ffprobe instalados e disponíveis no `PATH`, ou caminhos configurados no `.env`.
- Uma conta WhatsApp para parear como dispositivo vinculado.

## Instalação e configuração

No PowerShell, na pasta do projeto:

```powershell
npm install
Copy-Item .env.example .env
```

Edite `.env` e defina valores privados e fortes em `DASHBOARD_PASSWORD` e `SMS_WEBHOOK_TOKEN`. Configure também `SUBSCRIPTION_PAYMENT_NAME`, `SUBSCRIPTION_EMOLA_NUMBER` e `SUBSCRIPTION_MPESA_NUMBER`, que são incluídos nas mensagens de apresentação do plano. O plano semanal está configurado inicialmente a 5 MZN em `SUBSCRIPTION_PLAN_PRICE_MZN`. Se FFmpeg e ffprobe não estiverem no `PATH`, informe os caminhos em `FFMPEG_PATH` e `FFPROBE_PATH`. A duração máxima padrão é 10 segundos (`MAX_DURATION_SECONDS`).

## Iniciar

```powershell
npm start
```

Na primeira execução, escaneie o QR Code no WhatsApp em **Aparelhos conectados**. A sessão fica em `auth_info/` e é reutilizada nas próximas execuções.

Abra [http://localhost:3000](http://localhost:3000) e informe a senha definida em `DASHBOARD_PASSWORD`. O dashboard mostra o estado da ligação e os usuários, e permite administrar limites, suspensões e bloqueios.

Configure o SmsForwarder para enviar `POST http://<IP_TAILSCALE_DO_PC>:3000/webhook/sms`, com `x-webhook-token` igual ao `SMS_WEBHOOK_TOKEN` e corpo JSON `{ "sender": "...", "message": "...", "receivedAt": "..." }`. O endpoint processa confirmações recebidas de M-Pesa e e-Mola. O servidor só permite acesso remoto a esse endpoint; o dashboard e as APIs administrativas continuam restritos a pedidos locais. Restrinja também a porta `3000` à rede Tailscale no Firewall do Windows.

## Usar o bot

- Envie um vídeo com `!s` na legenda para criar um sticker animado.
- Ou selecione o vídeo já enviado, toque em **Responder** e escreva `!s`.
- Enviar `!s` sem um vídeo mostra como fazer o pedido. Escrever apenas a palavra `sticker` mostra as instruções; outras mensagens são ignoradas.
- Em grupos, `!s` na legenda ou numa resposta ao vídeo também faz o pedido; para outros comandos, mencione o bot ou responda a uma mensagem dele.
- Envie `!r` para consultar o enquadramento atual ou, por exemplo, `!r 9:16` para alterá-lo.
- Os comandos antigos `!sticker` e `!ratio` continuam aceitos como atalhos compatíveis.
- Para resgatar um pagamento, envie o ID da transação ou cole o SMS de confirmação. Um pagamento de pelo menos 5 MZN ativa 7 dias de stickers ilimitados; se o SMS ainda não chegou, o bot verifica o comprovativo durante cinco minutos.
- Se um vídeo estiver sendo processado, aguarde receber o sticker antes de enviar outro.

Todas as respostas textuais do bot incluem a assinatura TheGodValoi. O limite diário reseta à meia-noite, conforme o horário local do computador que executa o bot.

## Testes

```powershell
npm test
```

Os testes usam arquivos temporários; não modificam o banco de dados local.

## Dados e segurança

O dashboard e as APIs administrativas aceitam apenas conexões locais; somente o webhook de SMS, protegido por `SMS_WEBHOOK_TOKEN`, pode ser acedido remotamente. Restrinja a porta à interface/rede Tailscale e não a exponha à internet pública. Mantenha privadas a senha, o token e não compartilhe `auth_info/`, `.env` ou `data/`, que contêm sessão, configuração, comprovativos e dados de usuários. Esses caminhos estão excluídos pelo `.gitignore`.

O envio de sound stickers depende de campos protobuf não documentados e pode mudar com atualizações do WhatsApp ou Baileys. Se o servidor rejeitar o envio ou ocorrer um erro de upload, o bot pode enviar um sticker sem áudio como fallback.

## Licença

Este projeto é licenciado sob Apache-2.0. Consulte [LICENSE](./LICENSE) para os termos completos. A licença permite uso, modificação e distribuição, inclusive comercial, desde que seus termos e avisos aplicáveis sejam preservados.

Copyright 2026 TheGodValoi.
