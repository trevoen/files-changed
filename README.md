# files-changed

Mostra no chat do Claude Code, acima do prompt, a lista de arquivos que o Claude alterou na
conversa, com linhas adicionadas e removidas, no estilo do painel do Copilot no VS Code.

- **Keep** aceita as mudanças, **Undo** volta os arquivos ao original. Os dois existem para
  todos os arquivos de uma vez e para cada arquivo (✓ e ↺ ao passar o mouse na linha).
- Clicar no nome do arquivo leva à mudança; cliques seguidos passam para a próxima.
- A lista volta quando você retoma a conversa, mesmo depois de fechar o VS Code.

Rastreia só as ferramentas Edit e Write do Claude. Edições feitas por comandos no terminal
não entram. Testado no Windows com a extensão Claude Code 2.1.339 do VS Code.

## Instalação

### 1. Plugin do Claude Code

No prompt de uma sessão do Claude Code no terminal:

```
/plugin install files-changed --marketplace trevoen/files-changed
```

Responda `y` para adicionar o marketplace e escolha o escopo de usuário (o primeiro, com
Enter). Ou, direto num shell:

```
claude plugin install files-changed --marketplace trevoen/files-changed
```

### 2. Extensão do VS Code (opcional, recomendada)

Baixe [files-changed-editor-0.2.1.vsix](https://github.com/trevoen/files-changed/raw/main/editor/files-changed-editor-0.2.1.vsix).
No VS Code: **Extensions** (Ctrl+Shift+X) → **⋯** → **Install from VSIX...** → escolha o
arquivo. Depois, Ctrl+Shift+P → **Developer: Reload Window**.

Com a extensão, clicar num arquivo abre o diff inline: linhas removidas em vermelho, novas em
verde, e Keep / Undo em cada trecho. Sem ela, o clique só abre o arquivo na linha da mudança.

Na primeira execução, a extensão muda duas configurações globais do VS Code, para o diff
ficar em uma coluna e mostrar os botões: `diffEditor.renderSideBySide: false` e
`diffEditor.codeLens: true`. Você pode desfazer isso nas configurações.

## Como funciona

Plugin e extensão conversam por arquivos em `~/.claude/files-changed/sessions/`: a lista da
faixa e uma cópia do original de cada arquivo alterado. Pastas de conversas paradas há 14 dias
são apagadas sozinhas.

- `hooks/register.tsx`: o plugin (faixa no chat, rastreio de Edit/Write, sincronização)
- `editor/`: o código da extensão do VS Code e o `.vsix` pronto
- `tests/`: testes do plugin (`claude plugin test .`)

## Licença

MIT
