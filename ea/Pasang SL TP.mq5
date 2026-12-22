// Sets SL and TP on positions that you open yourself. It never opens or closes a position.
//
// It looks at the symbol of its chart only, at positions opened by hand or from the web page, and
// at those opened after it started. An SL or TP that is there already stays. When both are set it
// leaves the position alone, so you can move or remove them.
#property version     "1.00"
#property description "Memasang SL dan TP otomatis saat kamu membuka posisi. EA ini tidak membuka posisi."

enum ENUM_UNIT
  {
   UNIT_MONEY,  // Uang per posisi
   UNIT_PRICE,  // Jarak harga
   UNIT_POINT   // Point
  };

input ENUM_UNIT InpUnit = UNIT_MONEY; // Satuan SL dan TP
input double    InpSL   = 0;          // SL, isi 0 bila tidak dipasang
input double    InpTP   = 0;          // TP, isi 0 bila tidak dipasang

const long MAGIC_HAND = 0;
const long MAGIC_WEB  = 47391; // orders of the web page
const int  MAX_TRIES  = 30;

struct Seen
  {
   ulong             ticket;
   bool              done;
   int               tries;
   bool              waits;  // told that the price is too close
   ulong             next;   // not before this moment
  };
Seen g_seen[];

int OnInit()
  {
   if(InpSL < 0 || InpTP < 0 || (InpSL == 0 && InpTP == 0))
     {
      Print("Isi SL atau TP dengan angka di atas 0.");
      return INIT_PARAMETERS_INCORRECT;
     }
   if(!MQLInfoInteger(MQL_TRADE_ALLOWED))
     {
      Print("EA ini perlu izin order untuk memasang SL dan TP. Nyalakan \"Izinkan EA mengirim order\", lalu jalankan lagi.");
      return INIT_FAILED;
     }
   if(!TerminalInfoInteger(TERMINAL_CONNECTED))
     {
      Print("MT5 belum tersambung ke broker. Jalankan lagi setelah tersambung.");
      return INIT_FAILED;
     }
   for(int i = PositionsTotal() - 1; i >= 0; i--)
      g_seen[Find(PositionGetTicket(i))].done = true;
   EventSetTimer(1);
   PrintFormat("Siap di %s. SL %s, TP %s, satuan: %s. Posisi yang sudah terbuka tidak diubah.", _Symbol,
               Amount(InpSL), Amount(InpTP), InpUnit == UNIT_MONEY ? "uang (" + AccountInfoString(ACCOUNT_CURRENCY) + ") per posisi" : InpUnit == UNIT_PRICE ? "jarak harga" : "point");
   return INIT_SUCCEEDED;
  }

void OnDeinit(const int reason) { EventKillTimer(); }

void OnTradeTransaction(const MqlTradeTransaction &trans, const MqlTradeRequest &request, const MqlTradeResult &result)
  {
   if(trans.type == TRADE_TRANSACTION_DEAL_ADD)
      Scan();
  }

// For what could not be set at once.
void OnTimer() { Scan(); }

string Amount(const double value) { return value > 0 ? DoubleToString(value, 2) : "tidak dipasang"; }

int Find(const ulong ticket)
  {
   int count = ArraySize(g_seen);
   for(int i = 0; i < count; i++)
      if(g_seen[i].ticket == ticket)
         return i;
   ArrayResize(g_seen, count + 1, 64);
   ZeroMemory(g_seen[count]);
   g_seen[count].ticket = ticket;
   return count;
  }

void Scan()
  {
   for(int i = PositionsTotal() - 1; i >= 0; i--)
     {
      ulong ticket = PositionGetTicket(i);
      long magic = PositionGetInteger(POSITION_MAGIC);
      if(ticket == 0 || PositionGetString(POSITION_SYMBOL) != _Symbol || (magic != MAGIC_HAND && magic != MAGIC_WEB))
         continue;
      int at = Find(ticket);
      if(!g_seen[at].done && GetTickCount64() >= g_seen[at].next)
         Protect(g_seen[at]);
     }
  }

// How far from the open price, 0 when it cannot be told.
double Distance(const double amount)
  {
   if(InpUnit == UNIT_PRICE)
      return amount;
   if(InpUnit == UNIT_POINT)
      return amount * _Point;
   double open = PositionGetDouble(POSITION_PRICE_OPEN);
   double step = 100 * SymbolInfoDouble(_Symbol, SYMBOL_TRADE_TICK_SIZE);
   double profit = 0;
   if(!OrderCalcProfit(ORDER_TYPE_BUY, _Symbol, PositionGetDouble(POSITION_VOLUME), open, open + step, profit) || profit <= 0)
      return 0;
   return amount / profit * step;
  }

double Round(const double price)
  {
   double tick = SymbolInfoDouble(_Symbol, SYMBOL_TRADE_TICK_SIZE);
   return NormalizeDouble(MathRound(price / tick) * tick, _Digits);
  }

// The position of `seen` is selected.
void Protect(Seen &seen)
  {
   bool   buy  = PositionGetInteger(POSITION_TYPE) == POSITION_TYPE_BUY;
   double open = PositionGetDouble(POSITION_PRICE_OPEN);
   double sl   = PositionGetDouble(POSITION_SL);
   double tp   = PositionGetDouble(POSITION_TP);
   double side = buy ? 1 : -1;
   double now  = SymbolInfoDouble(_Symbol, buy ? SYMBOL_BID : SYMBOL_ASK); // closes the position
   double room = SymbolInfoInteger(_Symbol, SYMBOL_TRADE_STOPS_LEVEL) * _Point;
   bool   need_sl = InpSL > 0 && sl == 0;
   bool   need_tp = InpTP > 0 && tp == 0;
   if(!need_sl && !need_tp)
     {
      seen.done = true;
      return;
     }
   double new_sl = need_sl ? Round(open - side * Distance(InpSL)) : sl;
   double new_tp = need_tp ? Round(open + side * Distance(InpTP)) : tp;
   // The broker refuses a level that the price has passed or nearly reached.
   bool sl_fits = need_sl && new_sl > 0 && (now - new_sl) * side > room;
   bool tp_fits = need_tp && new_tp > 0 && (new_tp - now) * side > room;
   if(((need_sl && !sl_fits) || (need_tp && !tp_fits)) && !seen.waits)
     {
      seen.waits = true;
      PrintFormat("#%I64u: %s belum bisa dipasang karena terlalu dekat dengan harga sekarang atau sudah terlewati. EA mencoba lagi.", seen.ticket,
                  need_sl && !sl_fits ? (need_tp && !tp_fits ? "SL dan TP" : "SL") : "TP");
     }
   if(!sl_fits && !tp_fits)
      return;

   MqlTradeRequest request = {};
   MqlTradeResult  result  = {};
   request.action   = TRADE_ACTION_SLTP;
   request.position = seen.ticket;
   request.symbol   = _Symbol;
   request.sl       = sl_fits ? new_sl : sl;
   request.tp       = tp_fits ? new_tp : tp;
   if(OrderSend(request, result) && result.retcode == TRADE_RETCODE_DONE)
     {
      PrintFormat("#%I64u: %s %s, buka %s, SL %s, TP %s.", seen.ticket, buy ? "Buy" : "Sell", DoubleToString(PositionGetDouble(POSITION_VOLUME), 2),
                  DoubleToString(open, _Digits), DoubleToString(request.sl, _Digits), DoubleToString(request.tp, _Digits));
      seen.done = sl_fits == need_sl && tp_fits == need_tp;
      seen.next = GetTickCount64() + 2000; // until the terminal shows the new levels
      return;
     }
   seen.tries++;
   seen.next = GetTickCount64() + 2000;
   if(seen.tries == 1 || seen.tries == MAX_TRIES)
      PrintFormat("#%I64u: broker menolak SL dan TP, kode %u. %s", seen.ticket, result.retcode,
                  seen.tries < MAX_TRIES ? "EA mencoba lagi." : "EA berhenti mencoba untuk posisi ini. Pasang sendiri.");
   seen.done = seen.tries >= MAX_TRIES;
  }
