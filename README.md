[![Vuoi un sistema fatto su misura? Morph sviluppa software e automazioni per professionisti e PMI](assets/banner.png)](https://www.instagram.com/morph_pmi/)

# Morph Instagram Automation

Risponde da solo a chi commenta una parola chiave sotto i tuoi post Instagram: manda un messaggio privato con un pulsante, controlla se la persona ti segue e consegna il PDF o il link. Gira sul tuo account Cloudflare, con il piano gratuito.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/morph-universe/morph-instagram-automation)

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/pannello-scuro.png">
  <img src="assets/pannello-chiaro.png" alt="Il pannello: un post con la risposta accesa, i messaggi inviati, i link consegnati e i commenti">
</picture>

## Installazione

1. Crea un account gratuito su [GitHub](https://github.com/signup) e uno su [Cloudflare](https://dash.cloudflare.com/sign-up).
2. Premi il pulsante qui sopra e poi **New GitHub connection**. Se GitHub chiede quali repository usare, con un account nuovo scegli **All repositories**, altrimenti **Only select repositories** e una qualsiasi.
3. Se compare «Select a repository», non scegliere niente: torna qui e premi di nuovo il pulsante. In **Git account** scegli il tuo nome.
4. In `PANEL_PASSWORD` scrivi una password inventata da te, di almeno 16 caratteri, e salvala. Il resto lascialo com'è e premi **Deploy**: Cloudflare copia il progetto nel tuo GitHub, crea il database e lo spazio per i PDF e mette online il programma.
5. Apri l'indirizzo del programma ed entra con la password.
6. Nella pagina **Collegamento** scrivi nome ed email, poi incolla ID account, token e app secret presi da Meta. Porta su Meta i tre valori che il pannello ti mostra.

Le chiavi si inseriscono solo nel pannello, che le salva cifrate. Non scriverle mai nei file del progetto.

## Le tre pagine del pannello

| Pagina | A cosa serve |
| --- | --- |
| Collegamento | Stato del sistema, dati dell'account, valori da portare su Meta |
| Materiali | Parola chiave, titolo, PDF o link da mandare |
| Post | Stato di ogni post, messaggi inviati, link consegnati, commenti |

Si usa da computer e da telefono, in chiaro e in scuro: segue il tema del dispositivo. Dal telefono puoi aggiungerlo alla schermata Home.

## Limiti

- **Un solo account Instagram** per ogni installazione, e solo commenti sotto post e reel: niente storie, niente parole chiave scritte nei messaggi, niente percorsi a più domande.
- **Un messaggio privato per commento**, entro 7 giorni. Dopo il clic sul pulsante ci sono 24 ore. Sono regole di Meta.
- **Meta non notifica tutti i commenti.** Il programma rilegge i post ogni 5 minuti e recupera quelli persi, quindi una risposta può arrivare con qualche minuto di ritardo.
- **Il piano gratuito di Cloudflare concede 10 ms di calcolo per esecuzione.** Per un profilo normale basta. Con centinaia di commenti insieme alcune risposte partono in ritardo.
- **PDF fino a 20 MB** l'uno.
- **Nessun aggiornamento automatico e nessuna assistenza.** La tua copia è indipendente: se Meta cambia le sue regole, il codice va aggiornato.
- **La pagina privacy è un testo di base**, non rivisto da un legale.

## Personalizzarlo con Claude

Nella cartella [prompt](prompt) trovi tre testi pronti da incollare in Claude:

- [personalizza.txt](prompt/personalizza.txt): modifica il programma. Allega il file [src/index.js](src/index.js).
- [materiale.txt](prompt/materiale.txt): scrive il PDF da mandare a chi commenta.
- [crea-da-zero.txt](prompt/crea-da-zero.txt): fa riscrivere a Claude tutto il programma.

Per mettere online una modifica, nella tua copia su GitHub sostituisci il contenuto di `src/index.js` e conferma con **Commit changes**: Cloudflare aggiorna il programma da solo.

## Per chi sviluppa

```
npm install
npm test
```

I test girano in locale con un finto server di Meta. Per usare il pannello in locale copia `.dev.vars.example` in `.dev.vars`, cambia la password e lancia `npm run dev`.

I caratteri del pannello, in `public/caratteri`, sono Hanken Grotesk e Bricolage Grotesque, con licenza SIL Open Font.

## Vuoi un sistema fatto su misura?

Questo progetto fa una cosa sola. Se ti serve un'automazione più solida, collegata ai programmi che usi già e seguita nel tempo, la costruiamo noi: Morph sviluppa software su misura per professionisti e PMI. Scrivici su Instagram: [@morph_pmi](https://www.instagram.com/morph_pmi/).

## Licenza

[MIT](LICENSE). Progetto indipendente, non affiliato a Meta, Instagram, Cloudflare o ManyChat.
