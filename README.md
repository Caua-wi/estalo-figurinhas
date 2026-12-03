# Estalo · Estúdio local de figurinhas

Edite um MP4 no navegador e envie uma figurinha animada para uma única conversa privada do WhatsApp. O servidor escuta em 127.0.0.1. O arquivo original e a conversão ficam no computador. O envio da figurinha e do áudio usa a conexão da conta de teste com o WhatsApp.

O Estalo usa o motor de **Gabriel Fonseca Silva (@coelhobugado)**, criador do bot [whatsapp-figurinhas-com-som](https://github.com/coelhobugado/whatsapp-figurinhas-com-som). A interface acrescenta prévia, seleção de trecho, enquadramento e envio a um destino privado.

![Editor Estalo com a área de prévia, os controles de corte e a opção de vincular o WhatsApp](docs/editor.png)

## Do vídeo à conversa

```mermaid
flowchart LR
    A["MP4 no computador"] --> B["Escolher trecho e enquadramento"]
    B --> C["FFmpeg"]
    C --> D["Animação WebP"]
    C --> E["Áudio Ogg/Opus"]
    D --> F["Baileys monta a mensagem"]
    E --> F
    F --> G["Figurinha na conversa privada"]
```

## Iniciar no Windows

1. Baixe o repositório em **Code → Download ZIP** e extraia a pasta. Use Windows x64, Node.js 22.12 ou superior com npm e um navegador como Edge ou Chrome. A instalação das dependências e a conexão ao WhatsApp precisam de internet. O projeto inclui FFmpeg e FFprobe nas dependências. Para usar binários próprios, configure `FFMPEG_PATH` e `FFPROBE_PATH` no arquivo `.env`; o FFmpeg precisa de libwebp, libwebp_anim, libopus e libx264.
2. Dê dois cliques em **Iniciar.cmd** nesta pasta. Ele prepara o arquivo de configuração e instala as dependências se necessário. Deixe a janela aberta enquanto usa o estúdio. Se ela indicar que a porta já está em uso por outra instância do Estalo, use o editor já aberto.
3. Abra [o editor local](http://127.0.0.1:3971). Clique em **Vincular WhatsApp** e **Vincular conta de teste**, ou em **Escanear QR** se o QR já estiver pronto. No celular da conta de teste, abra **Aparelhos conectados → Conectar aparelho** e leia o QR exibido no computador. Se expirar, use o QR atualizado no mesmo painel.
4. Selecione um MP4 de até 64 MiB. Ajuste início e fim (0,2 a 8 s), escolha imagem inteira com bordas transparentes ou recorte quadrado central e clique em **Ouvir trecho**. H.264 com AAC é uma boa opção para prévia no Windows.
5. Clique em **Enviar pro meu WhatsApp**. Aguarde a conversão e o envio. Abra a figurinha no celular para conferir o som, salvar nos favoritos ou encaminhar.

### Escolher o destino

Por padrão, `DESTINO=self` envia para a conversa **com você** da conta de teste vinculada. Para receber no seu WhatsApp pessoal, abra o arquivo local `.env` (copie `.env.example` se necessário) e troque `self` pelo número completo com DDI e DDD, apenas dígitos. Feche o servidor com Ctrl+C e inicie novamente para aplicar. O navegador mostra o final do número configurado. O servidor escolhe o destino e rejeita pedidos que tentem informar outro destinatário.

### Iniciar pelo PowerShell

Na pasta que contém este README, execute os comandos abaixo. Preserve o arquivo de configuração se ele já existir.

```powershell
if (!(Test-Path .env)) { Copy-Item .env.example .env }
npm.cmd ci --omit=peer
npm.cmd start
```

## Sessão e desvinculação

O QR fica em memória. A sessão persiste em `.local/session`. O Git ignora `.local/`, `.env`, dependências e imagens de QR. Os MP4 enviados ao editor ficam em `.local/uploads` por cerca de uma hora, com limpeza durante a execução e na inicialização. Uma reinicialização exige selecionar o vídeo novamente.

Para desvincular, no celular da conta de teste abra **Aparelhos conectados**, selecione a sessão deste computador e toque em **Desconectar**. Encerre o servidor e exclua somente a pasta `.local/session` deste projeto pelo Explorador. A próxima vinculação pedirá um novo QR.

## Conversão, envio e som

O motor gera a animação WebP de 512 × 512 e extrai o mesmo trecho de áudio em Ogg/Opus. Se a extração falhar, ele tenta novamente após terminar a conversão da imagem. Se a segunda tentativa falhar, interrompe o envio e mostra o detalhe do erro. O Baileys envia as duas mídias e as associa numa mensagem de figurinha sonora. Para trechos silenciosos, ausência de faixa ou falha na preparação da mensagem sonora pelo Baileys, o editor informa o envio da versão sem som quando ele tem sucesso. Em caso de confirmação ambígua de envio, confira a conversa antes de tentar novamente.

O estado **enviada** informa que a chamada de envio pelo bot terminou. A reprodução depende do cliente WhatsApp e do suporte ao formato sonoro não oficial. A confirmação auditiva precisa ser feita no aparelho.

## Verificação

Execute `npm.cmd test` para recriar os testes locais. Eles geram seus próprios MP4 temporários e rodam sem vincular uma conta.

| Verificação | O que conferir |
| --- | --- |
| Upload HTTP de MP4 com vídeo e áudio | Passou com arquivo de 4 s. Arquivo inválido, origem externa e corte invertido foram rejeitados. |
| Corte de 2,25 a 3,50 s | Passou nos dois enquadramentos. O quadro central e a frequência de 880 Hz identificaram o trecho correto. |
| Conversão | Passou. WebP animado 512 × 512 e Opus mono com aproximadamente 1,25 s. Vídeo sem faixa e faixa em silêncio foram identificados separadamente. |
| Preparação do envio | Verificada com transporte simulado. O Baileys montou uma mensagem de figurinha animada com o áudio associado. |
| Vínculo | Cada instalação começa desconectada. Leia o QR local usando sua própria conta de teste. |
| WhatsApp no celular | **Pendente.** Envie um trecho de som reconhecível, toque na figurinha, confira o áudio e teste salvar ou encaminhar. |
| WhatsApp Web | **Pendente, independente do celular.** Abra a mesma mensagem na Web, confira o volume e registre se tocou. |

## Créditos e licença

O motor em `engine/` adapta a conversão, os metadados WebP, a seleção da versão do WhatsApp e o envio de [whatsapp-figurinhas-com-som](https://github.com/coelhobugado/whatsapp-figurinhas-com-som/tree/957c442f5666563172fa5047c29e1b1c1c0cbd70), © 2026 Gabriel Fonseca Silva (coelhobugado). A licença MIT original acompanha o projeto em [LICENSE](LICENSE). As dependências e os binários do FFmpeg mantêm suas próprias licenças. O fluxo de edição se inspira no [editor do Stikader](https://stikader.com.br/criar) e na [tela de vinculação](https://stikader.com.br/alugar).
