# TheGodValoi WhatsApp Sticker Bot

Bot de WhatsApp em Node.js que cria stickers animados a partir de vídeos e stickers estáticos a partir de uma imagem e um áudio. O projeto usa Baileys para a ligação ao WhatsApp, FFmpeg para processar mídia e Express para o dashboard administrativo local.

## Funcionalidades

- Criação de stickers animados a partir de vídeos de até 10 segundos.
- Criação de stickers com áudio a partir de uma imagem e um áudio enviados em qualquer ordem.
- Tentativa de envio como sound sticker em uma única mensagem. O protocolo usado não é documentado pelo WhatsApp; se o upload ou o envio falhar, o bot registra o erro e tenta enviar um sticker normal.
- Enquadramento configurável por usuário: `!ratio 1:1`, `!ratio 9:16`, `!ratio 16:9`, `!ratio 4:3` ou `!ratio 3:4`. O conteúdo é ampliado e cortado para preencher a área escolhida; o canvas final do sticker continua sendo 512×512.
- Limite padrão de três criações por usuário por dia, com ajustes individuais no dashboard.
- Bloqueio e suspensão temporária de usuários, com notificações pelo WhatsApp.
- Proteção contra flood: outro vídeo enviado enquanto uma solicitação anterior está na fila ou em processamento é recusado; o usuário deve aguardar o sticker anterior.
- Dashboard administrativo protegido por senha e disponível apenas em `localhost`.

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

Edite `.env` e defina uma senha forte em `DASHBOARD_PASSWORD`. Se FFmpeg e ffprobe não estiverem no `PATH`, informe os caminhos em `FFMPEG_PATH` e `FFPROBE_PATH`. A duração máxima padrão é 10 segundos (`MAX_DURATION_SECONDS`).

## Iniciar

```powershell
npm start
```

Na primeira execução, escaneie o QR Code no WhatsApp em **Aparelhos conectados**. A sessão fica em `auth_info/` e é reutilizada nas próximas execuções.

Abra [http://localhost:3000](http://localhost:3000) e informe a senha definida em `DASHBOARD_PASSWORD`. O dashboard mostra o estado da ligação e os usuários, e permite administrar limites, suspensões e bloqueios.

## Usar o bot

- Envie um vídeo para criar um sticker animado.
- Envie uma imagem e um áudio ou nota de voz para criar um sticker com áudio.
- Em grupos, mencione o bot ou responda a uma mensagem dele.
- Envie `!ratio` para consultar o enquadramento atual ou, por exemplo, `!ratio 9:16` para alterá-lo.
- Se um vídeo estiver sendo processado, aguarde receber o sticker antes de enviar outro.

Todas as respostas textuais do bot incluem a assinatura TheGodValoi. O limite diário reseta à meia-noite, conforme o horário local do computador que executa o bot.

## Testes

```powershell
npm test
```

Os testes usam arquivos temporários; não modificam o banco de dados local.

## Dados e segurança

O dashboard escuta somente em `127.0.0.1`; não o exponha diretamente à internet. Mantenha privada a senha do dashboard e não compartilhe `auth_info/`, `.env` ou `data/`, que contêm sessão, configuração e dados de usuários. Esses caminhos estão excluídos pelo `.gitignore`.

O envio de sound stickers depende de campos protobuf não documentados e pode mudar com atualizações do WhatsApp ou Baileys. Se o servidor rejeitar o envio ou ocorrer um erro de upload, o bot pode enviar um sticker sem áudio como fallback.

## Licença

Este projeto é licenciado sob Apache-2.0. Consulte [LICENSE](./LICENSE) para os termos completos. A licença permite uso, modificação e distribuição, inclusive comercial, desde que seus termos e avisos aplicáveis sejam preservados.

Copyright 2026 TheGodValoi.
