// Bridge to mt5d, see docs/PROTOCOL.md (v1). It trades only on a demo account.
// Needs 127.0.0.1 in Tools > Options > Experts > Allow WebRequest, set once by hand.
#property strict

input ushort PORT = 47391;         // of mt5d; each account has its own, set with ExpertParameters
const string HOST = "127.0.0.1";
const int    TIMER_MS = 50;
const ulong  CONNECT_INTERVAL = 1000;
const uint   CONNECT_TIMEOUT = 1000;
const uint   SEND_TIMEOUT = 500;    // one SocketSend call
const ulong  SEND_DEADLINE = 1500;  // one whole line
const int    MAX_RX = 1024 * 1024;
const int    MAX_LINE = 4 * 1024 * 1024; // mt5d drops the connection at this size
const int    MAX_BARS = 5000;
const int    MAX_DAYS = 365;
const int    MAX_HISTORY = 500;
#define HISTORY_SLOTS 1021          // a prime above 2 * MAX_HISTORY
const ulong  SETTLE_TIME = 1000;    // the last part may still be added to the bars
const ulong  STALL_TIME = 30000;    // without new bars: answer with what is there
const ulong  LOADER_TIMEOUT = 600000;
const long   MAGIC = 47391;
const string EXPERT_TEMPLATE = "\\Profiles\\Templates\\mt5d-expert.tpl"; // written by mt5d
// mt5d waits 10 seconds in total, so an old trade request must not be sent.
const ulong  TRADE_MAX_AGE = 1500;
const ulong  TRADE_TIMEOUT = 8000;
const ulong  LISTING_SLICE = 250;   // time for symbols in one timer event

enum ERROR_CODE
  {
   ERR_BAD_REQUEST = 1,
   ERR_UNKNOWN_SYMBOL = 2,
   ERR_NOT_READY = 3,
   ERR_BAD_DATA = 4,
   ERR_REFUSED = 10,
   ERR_INVALID = 11,
   ERR_UNKNOWN_TICKET = 12,
   ERR_UNKNOWN_OUTCOME = 13,
  };

struct Sub
  {
   string            name;
   bool              selected;
   long              ms;
   double            bid;
   double            ask;
  };

// A Mt5Bars indicator that loads and holds the bars of one symbol and timeframe.
struct Loader
  {
   string            name;
   ENUM_TIMEFRAMES   tf;
   int               handle;
   int               wanted;
   int               bars;
   ulong             changed;  // when `bars` last changed
   bool              complete; // there is no more history than this
   ulong             used;
  };

struct Request
  {
   long              id;       // -1 when missing or invalid
   string            t;
   string            s;
   string            tf;
   long              count;
   long              days;
   bool              has_symbols;
   string            symbols[];
   string            side;
   string            type;
   double            vol;
   double            price;
   double            sl;
   double            tp;
   long              ticket;
   long              chart;
   string            seen;     // the names of the valid fields, each followed by a space
  };

// The sums over all deals of one position, see HandleHistory().
struct ClosedPosition
  {
   ulong             ticket;   // 0 for a free slot
   string            s;
   bool              buy;
   double            rest;     // volume that is open after the deals so far
   double            opened;
   double            open_value;
   double            closed;
   double            close_value;
   long              open_ms;  // 0 until an entry was found
   long              close_ms;
   double            profit;
   double            swap;
   double            fee;
   string            by;
   long              magic;
  };

// A line from mt5d that waits to be handled.
struct Line
  {
   string            text;
   ulong             received;
  };

// A trade request that was sent and not answered yet.
struct Trade
  {
   long              id;       // -1 when its connection is gone
   uint              request_id;
   ulong             deadline;
   MqlTradeRequest   request;
   ulong             position; // identifier of the position to close, 0 for none
   uint              retcode;  // 0 until the server has answered
   string            comment;
   ulong             order;
   double            price;
   double            vol;
  };

int    g_sock = INVALID_HANDLE;
string g_identity;             // login and hello of this connection
uchar  g_rx[];
Sub    g_subs[];
Line   g_lines[];
Trade  g_trades[];
bool   g_trade_changed;        // positions or orders may have changed
Loader g_loaders[];
string g_account, g_positions, g_orders; // last lines sent on this connection
ulong  g_next_connect, g_next_beat, g_next_slow;
bool   g_connect_failed;
long   g_listing_id;           // the symbols request in progress, -1 for none
int    g_listing_next;
string g_listing;
bool   g_bad_number;           // set by Num() when a value is not finite
long   g_verified_login;       // the last login seen with a server connection

int OnInit()
  {
   return EventSetMillisecondTimer(TIMER_MS) ? INIT_SUCCEEDED : INIT_FAILED;
  }

void OnDeinit(const int reason)
  {
   EventKillTimer();
   Disconnect();
   for(int i = 0; i < ArraySize(g_loaders); i++)
      IndicatorRelease(g_loaders[i].handle);
   ArrayResize(g_loaders, 0);
  }

void OnTimer()
  {
   // A fresh connection is the only way to send a new hello.
   if(g_sock != INVALID_HANDLE && Identity() != g_identity)
     {
      Print("account state changed, reconnecting");
      Disconnect();
     }
   if(g_sock == INVALID_HANDLE)
     {
      if(GetTickCount64() < g_next_connect)
         return;
      g_next_connect = GetTickCount64() + CONNECT_INTERVAL;
      if(!Connect())
         return;
     }
   Beat();
   SettleTrades();
   if(g_trade_changed)
     {
      g_trade_changed = false;
      SendChanged(PositionsLine(), g_positions);
      SendChanged(OrdersLine(), g_orders);
     }
   Receive();
   SendTicks();
   if(GetTickCount64() >= g_next_slow)
     {
      g_next_slow = GetTickCount64() + 1000;
      SendState();
      SelectMissing();
      ReleaseLoaders();
     }
  }

//--- connection

bool Connect()
  {
   ResetLastError();
   g_sock = SocketCreate();
   if(g_sock == INVALID_HANDLE || !SocketConnect(g_sock, HOST, PORT, CONNECT_TIMEOUT))
     {
      if(!g_connect_failed)
         Print("connect failed, error ", GetLastError(), ", retrying every second");
      g_connect_failed = true;
      Disconnect();
      return false;
     }
   g_connect_failed = false;
   SocketTimeouts(g_sock, SEND_TIMEOUT, SEND_TIMEOUT);
   ArrayResize(g_rx, 0);
   ArrayResize(g_lines, 0);
   ArrayResize(g_subs, 0);
   g_account = g_positions = g_orders = "";
   g_next_beat = g_next_slow = 0;
   g_listing_id = -1;
   g_identity = Identity();
   Print("connected");
   return Send(StringSubstr(g_identity, StringFind(g_identity, "{")));
  }

void Disconnect()
  {
   if(g_sock != INVALID_HANDLE)
      SocketClose(g_sock);
   g_sock = INVALID_HANDLE;
   // Request ids start again on the next connection.
   for(int i = 0; i < ArraySize(g_trades); i++)
      g_trades[i].id = -1;
  }

void Drop(const string reason)
  {
   Print("disconnected: ", reason, ", error ", GetLastError());
   Disconnect();
  }

bool Send(const string line)
  {
   if(g_sock == INVALID_HANDLE)
      return false;
   uchar data[];
   int left = StringToCharArray(line + "\n", data, 0, WHOLE_ARRAY, CP_UTF8) - 1;
   ulong deadline = GetTickCount64() + SEND_DEADLINE;
   ResetLastError();
   while(true)
     {
      int sent = SocketSend(g_sock, data, left);
      if(sent >= left)
         return true;
      if(sent < 0 || GetTickCount64() >= deadline)
        {
         Drop("send failed");
         return false;
        }
      ArrayRemove(data, 0, sent);
      left -= sent;
     }
   return false;
  }

// Reads what is available and handles at most one request, so that a burst
// of requests does not hold back beats and ticks.
void Receive()
  {
   if(g_sock == INVALID_HANDLE)
      return;
   ResetLastError();
   uint available = SocketIsReadable(g_sock);
   if(available > 0)
     {
      uchar chunk[];
      int got = SocketRead(g_sock, chunk, available, 100);
      if(got > 0)
         ArrayCopy(g_rx, chunk, ArraySize(g_rx), 0, got);
     }
   else
      if(!SocketIsConnected(g_sock))
        {
         Drop("closed by mt5d");
         return;
        }

   int size = ArraySize(g_rx), start = 0;
   for(int i = 0; i < size; i++)
      if(g_rx[i] == '\n')
        {
         int count = ArraySize(g_lines);
         ArrayResize(g_lines, count + 1, 64);
         g_lines[count].text = CharArrayToString(g_rx, start, i - start, CP_UTF8);
         g_lines[count].received = GetTickCount64();
         start = i + 1;
        }
   if(start > 0)
      ArrayRemove(g_rx, 0, start);
   if(size - start > MAX_RX)
     {
      Drop("request too long");
      return;
     }
   if(g_listing_id >= 0)
      ContinueSymbols();
   else if(ArraySize(g_lines) > 0)
     {
      Line line = g_lines[0];
      ArrayRemove(g_lines, 0, 1);
      Handle(line);
     }
  }

void Beat()
  {
   if(GetTickCount64() < g_next_beat)
      return;
   g_next_beat = GetTickCount64() + 1000;
   Send(StringFormat("{\"t\":\"beat\",\"ms\":%I64d}", (long)TimeTradeServer() * 1000));
  }

//--- messages

// The login, then the hello line. Without a login MT5 reports trade mode 0,
// which is also ACCOUNT_TRADE_MODE_DEMO, and a login can be set before the
// server has confirmed it. The account counts only after that confirmation.
string Identity()
  {
   long login = AccountInfoInteger(ACCOUNT_LOGIN);
   string currency = AccountInfoString(ACCOUNT_CURRENCY);
   if(login != 0 && currency != "" && TerminalInfoInteger(TERMINAL_CONNECTED))
      g_verified_login = login;
   bool verified = login != 0 && currency != "" && login == g_verified_login;
   bool demo = verified && AccountInfoInteger(ACCOUNT_TRADE_MODE) == ACCOUNT_TRADE_MODE_DEMO;
   bool hedging = verified && AccountInfoInteger(ACCOUNT_MARGIN_MODE) == ACCOUNT_MARGIN_MODE_RETAIL_HEDGING;
   bool trade_allowed = verified && AccountInfoInteger(ACCOUNT_TRADE_ALLOWED) && AccountInfoInteger(ACCOUNT_TRADE_EXPERT)
                        && TerminalInfoInteger(TERMINAL_TRADE_ALLOWED) && MQLInfoInteger(MQL_TRADE_ALLOWED);
   return IntegerToString(login) + " " + IntegerToString(AccountInfoInteger(ACCOUNT_TRADE_MODE))
          + StringFormat(" {\"t\":\"hello\",\"v\":1,\"build\":%d,\"demo\":%s,\"hedging\":%s,\"currency\":%s,\"trade_allowed\":%s}",
                         TerminalInfoInteger(TERMINAL_BUILD), Bool(demo), Bool(hedging), Quote(currency), Bool(trade_allowed));
  }

void SendTicks()
  {
   for(int i = 0; i < ArraySize(g_subs); i++)
     {
      MqlTick tick;
      if(!g_subs[i].selected || !SymbolInfoTick(g_subs[i].name, tick) || tick.time_msc == 0)
         continue;
      if(tick.time_msc == g_subs[i].ms && tick.bid == g_subs[i].bid && tick.ask == g_subs[i].ask)
         continue;
      g_subs[i].ms = tick.time_msc;
      g_subs[i].bid = tick.bid;
      g_subs[i].ask = tick.ask;
      g_bad_number = false;
      string line = StringFormat("{\"t\":\"tick\",\"s\":%s,\"ms\":%I64d,\"bid\":%s,\"ask\":%s}",
                                 Quote(g_subs[i].name), tick.time_msc, Num(tick.bid), Num(tick.ask));
      if(!g_bad_number)
         Send(line);
     }
  }

// Symbols can become available after the subscription, while the terminal
// is still loading them.
void SelectMissing()
  {
   for(int i = 0; i < ArraySize(g_subs); i++)
      if(!g_subs[i].selected)
         g_subs[i].selected = SymbolSelect(g_subs[i].name, true);
  }

void SendState()
  {
   SendChanged(AccountLine(), g_account);
   SendChanged(PositionsLine(), g_positions);
   SendChanged(OrdersLine(), g_orders);
  }

// An empty line means that the data could not be read; the next call tries again.
void SendChanged(const string line, string &last)
  {
   if(line != "" && line != last && Send(line))
      last = line;
  }

string AccountLine()
  {
   g_bad_number = false;
   string line = StringFormat("{\"t\":\"account\",\"balance\":%s,\"equity\":%s,\"margin\":%s,\"free\":%s}",
                              Num(AccountInfoDouble(ACCOUNT_BALANCE)), Num(AccountInfoDouble(ACCOUNT_EQUITY)),
                              Num(AccountInfoDouble(ACCOUNT_MARGIN)), Num(AccountInfoDouble(ACCOUNT_MARGIN_FREE)));
   return g_bad_number ? "" : line;
  }

string PositionsLine()
  {
   g_bad_number = false;
   string items = "";
   int total = PositionsTotal();
   for(int i = 0; i < total; i++)
     {
      ulong ticket = PositionGetTicket(i);
      if(ticket == 0)
         return ""; // the list changed meanwhile
      if(i > 0)
         items += ",";
      items += StringFormat("{\"ticket\":%I64u,\"s\":%s,\"side\":\"%s\",\"vol\":%s,\"open\":%s,\"sl\":%s,\"tp\":%s,\"profit\":%s,\"ms\":%I64d,\"magic\":%I64d}",
                            ticket, Quote(PositionGetString(POSITION_SYMBOL)),
                            PositionGetInteger(POSITION_TYPE) == POSITION_TYPE_BUY ? "buy" : "sell",
                            Num(PositionGetDouble(POSITION_VOLUME)), Num(PositionGetDouble(POSITION_PRICE_OPEN)),
                            Num(PositionGetDouble(POSITION_SL)), Num(PositionGetDouble(POSITION_TP)),
                            Num(PositionGetDouble(POSITION_PROFIT)),
                            PositionGetInteger(POSITION_TIME_MSC), PositionGetInteger(POSITION_MAGIC));
     }
   return g_bad_number ? "" : "{\"t\":\"positions\",\"items\":[" + items + "]}";
  }

string OrdersLine()
  {
   g_bad_number = false;
   string items = "";
   int total = OrdersTotal();
   for(int i = 0; i < total; i++)
     {
      ulong ticket = OrderGetTicket(i);
      if(ticket == 0)
         return ""; // the list changed meanwhile
      string type = OrderTypeName(OrderGetInteger(ORDER_TYPE));
      if(type == "")
         continue; // a market order that is being executed
      if(items != "")
         items += ",";
      items += StringFormat("{\"ticket\":%I64u,\"s\":%s,\"type\":\"%s\",\"vol\":%s,\"price\":%s,\"sl\":%s,\"tp\":%s,\"ms\":%I64d,\"magic\":%I64d}",
                            ticket, Quote(OrderGetString(ORDER_SYMBOL)), type,
                            Num(OrderGetDouble(ORDER_VOLUME_CURRENT)), Num(OrderGetDouble(ORDER_PRICE_OPEN)),
                            Num(OrderGetDouble(ORDER_SL)), Num(OrderGetDouble(ORDER_TP)),
                            OrderGetInteger(ORDER_TIME_SETUP_MSC), OrderGetInteger(ORDER_MAGIC));
     }
   return g_bad_number ? "" : "{\"t\":\"orders\",\"items\":[" + items + "]}";
  }

string OrderTypeName(const long type)
  {
   switch((int)type)
     {
      case ORDER_TYPE_BUY_LIMIT:
         return "buy_limit";
      case ORDER_TYPE_SELL_LIMIT:
         return "sell_limit";
      case ORDER_TYPE_BUY_STOP:
         return "buy_stop";
      case ORDER_TYPE_SELL_STOP:
         return "sell_stop";
      case ORDER_TYPE_BUY_STOP_LIMIT:
         return "buy_stop_limit";
      case ORDER_TYPE_SELL_STOP_LIMIT:
         return "sell_stop_limit";
     }
   return "";
  }

//--- requests

// Every path of a request with an id sends exactly one result.
void Handle(const Line &line)
  {
   Request request;
   bool valid = ParseRequest(line.text, request);
   if(request.id < 0)
     {
      Print("request without a usable id ignored");
      return;
     }
   if(!valid)
      SendError(request.id, ERR_BAD_REQUEST, "malformed request");
   else if(request.t == "sub")
      HandleSub(request);
   else if(request.t == "symbols")
     {
      g_listing_id = request.id;
      g_listing_next = 0;
      g_listing = "[";
     }
   else if(request.t == "bars")
      HandleBars(request);
   else if(request.t == "history")
      HandleHistory(request);
   else if(request.t == "open" || request.t == "modify" || request.t == "close" || request.t == "cancel" || request.t == "expert")
     {
      if(GetTickCount64() - line.received > TRADE_MAX_AGE)
         SendError(request.id, ERR_NOT_READY, "the EA was busy, nothing was sent");
      else if(request.t == "expert")
         HandleExpert(request);
      else
         HandleTrade(request);
     }
   else
      SendError(request.id, ERR_BAD_REQUEST, "unknown request");
  }

void SendError(const long id, const int code, const string msg)
  {
   Send(StringFormat("{\"t\":\"result\",\"id\":%I64d,\"ok\":false,\"code\":%d,\"msg\":%s,\"data\":null}", id, code, Quote(msg)));
  }

void SendResult(const long id, const string data)
  {
   // A character takes at most 3 bytes in UTF-8.
   if(g_bad_number)
      SendError(id, ERR_BAD_DATA, "MT5 returned a number that is not finite");
   else if(StringLen(data) > MAX_LINE / 3 && StringToUtf8Size(data) > MAX_LINE - 200)
      SendError(id, ERR_BAD_DATA, "the answer is too long");
   else
      Send("{\"t\":\"result\",\"id\":" + IntegerToString(id) + ",\"ok\":true,\"code\":0,\"msg\":\"\",\"data\":" + data + "}");
  }

int StringToUtf8Size(const string text)
  {
   uchar data[];
   return StringToCharArray(text, data, 0, WHOLE_ARRAY, CP_UTF8);
  }

void HandleSub(const Request &request)
  {
   if(!request.has_symbols)
     {
      SendError(request.id, ERR_BAD_REQUEST, "symbols must be a list of strings");
      return;
     }
   int total = ArraySize(request.symbols);
   ArrayResize(g_subs, total);
   string missing = "";
   for(int i = 0; i < total; i++)
     {
      g_subs[i].name = request.symbols[i];
      g_subs[i].ms = 0;
      g_subs[i].selected = SymbolSelect(g_subs[i].name, true);
      if(!g_subs[i].selected)
         missing += (missing == "" ? "" : ", ") + g_subs[i].name;
      Beat();
     }
   g_bad_number = false;
   if(missing == "")
      SendResult(request.id, "null");
   else
      SendError(request.id, ERR_UNKNOWN_SYMBOL, "unknown symbols: " + missing);
  }

// Ten thousand symbols take seconds, so the list is built in slices.
void ContinueSymbols()
  {
   g_bad_number = false;
   ulong end = GetTickCount64() + LISTING_SLICE;
   int total = SymbolsTotal(false);
   while(g_listing_next < total && !g_bad_number && GetTickCount64() < end)
     {
      string name = SymbolName(g_listing_next++, false);
      if(name == "")
         continue; // the list changed meanwhile
      StringAdd(g_listing, StringFormat("%s{\"s\":%s,\"desc\":%s,\"digits\":%d,\"vol_min\":%s,\"vol_step\":%s,\"vol_max\":%s}",
                                        StringLen(g_listing) > 1 ? "," : "", Quote(name), Quote(SymbolInfoString(name, SYMBOL_DESCRIPTION)),
                                        (int)SymbolInfoInteger(name, SYMBOL_DIGITS),
                                        Num(SymbolInfoDouble(name, SYMBOL_VOLUME_MIN)), Num(SymbolInfoDouble(name, SYMBOL_VOLUME_STEP)),
                                        Num(SymbolInfoDouble(name, SYMBOL_VOLUME_MAX))));
     }
   if(g_listing_next < total && !g_bad_number)
      return;
   long id = g_listing_id;
   g_listing_id = -1;
   SendResult(id, g_listing + "]");
   g_listing = "";
  }

void HandleBars(const Request &request)
  {
   ENUM_TIMEFRAMES tf = Timeframe(request.tf);
   if(request.s == "" || tf == PERIOD_CURRENT || request.count < 1 || request.count > MAX_BARS)
     {
      SendError(request.id, ERR_BAD_REQUEST, "bars needs s, a known tf and a count from 1 to " + IntegerToString(MAX_BARS));
      return;
     }
   if(!SymbolSelect(request.s, true))
     {
      SendError(request.id, ERR_UNKNOWN_SYMBOL, "unknown symbol");
      return;
     }
   // In an EA CopyRates and SERIES_FIRSTDATE wait for history, 18 seconds in one
   // case. Only the indicator loads it; this function just reads its buffers.
   int i = FindLoader(request.s, tf, (int)request.count);
   if(i < 0)
     {
      SendError(request.id, ERR_BAD_DATA, "cannot start Mt5Bars");
      return;
     }
   ulong now = GetTickCount64();
   int bars = BarsCalculated(g_loaders[i].handle);
   if(bars != g_loaders[i].bars)
     {
      g_loaders[i].bars = bars;
      g_loaders[i].changed = now;
     }
   g_loaders[i].used = now;
   double all_loaded[];
   if(!g_loaders[i].complete && bars > 0 && CopyBuffer(g_loaders[i].handle, 6, 0, 1, all_loaded) == 1)
      g_loaders[i].complete = now - g_loaders[i].changed >= (all_loaded[0] == 1 ? SETTLE_TIME : STALL_TIME);
   double time[], open[], high[], low[], close[], volume[], check[];
   int count = (int)MathMin(request.count, bars);
   if(bars <= 0 || (bars < request.count && !g_loaders[i].complete) || !SeriesInfoInteger(request.s, tf, SERIES_SYNCHRONIZED)
      || CopyBuffer(g_loaders[i].handle, 0, 0, count, time) != count
      || CopyBuffer(g_loaders[i].handle, 1, 0, count, open) != count
      || CopyBuffer(g_loaders[i].handle, 2, 0, count, high) != count
      || CopyBuffer(g_loaders[i].handle, 3, 0, count, low) != count
      || CopyBuffer(g_loaders[i].handle, 4, 0, count, close) != count
      || CopyBuffer(g_loaders[i].handle, 5, 0, count, volume) != count
      // A bar that starts meanwhile shifts the buffers.
      || CopyBuffer(g_loaders[i].handle, 0, 0, count, check) != count
      || ArrayCompare(time, check) != 0)
     {
      SendError(request.id, ERR_NOT_READY, "history not ready, try again");
      return;
     }
   g_bad_number = false;
   string data = "[";
   for(int k = 0; k < count; k++)
      StringAdd(data, StringFormat("%s[%I64d,%s,%s,%s,%s,%I64d]", k > 0 ? "," : "", (long)time[k],
                                   Num(open[k]), Num(high[k]), Num(low[k]), Num(close[k]), (long)volume[k]));
   StringAdd(data, "]");
   SendResult(request.id, data);
  }

// Starts the indicator at the first request, and again when more bars are
// wanted. -1 when that fails.
int FindLoader(const string name, const ENUM_TIMEFRAMES tf, const int wanted)
  {
   int i = 0, total = ArraySize(g_loaders);
   while(i < total && (g_loaders[i].name != name || g_loaders[i].tf != tf))
      i++;
   if(i < total && (g_loaders[i].wanted >= wanted || g_loaders[i].complete))
      return i;
   int handle = iCustom(name, tf, "Mt5Bars", wanted);
   if(handle == INVALID_HANDLE)
      return -1;
   if(i < total)
      IndicatorRelease(g_loaders[i].handle);
   else
      ArrayResize(g_loaders, total + 1);
   g_loaders[i].name = name;
   g_loaders[i].tf = tf;
   g_loaders[i].handle = handle;
   g_loaders[i].wanted = wanted;
   g_loaders[i].bars = -1;
   g_loaders[i].complete = false;
   g_loaders[i].changed = g_loaders[i].used = GetTickCount64();
   return i;
  }

void ReleaseLoaders()
  {
   for(int i = ArraySize(g_loaders) - 1; i >= 0; i--)
      if(GetTickCount64() - g_loaders[i].used > LOADER_TIMEOUT)
        {
         IndicatorRelease(g_loaders[i].handle);
         ArrayRemove(g_loaders, i, 1);
        }
  }

// PERIOD_CURRENT when the name is unknown.
ENUM_TIMEFRAMES Timeframe(const string name)
  {
   static const ENUM_TIMEFRAMES all[] =
     {
      PERIOD_M1, PERIOD_M2, PERIOD_M3, PERIOD_M4, PERIOD_M5, PERIOD_M6, PERIOD_M10, PERIOD_M12, PERIOD_M15, PERIOD_M20, PERIOD_M30,
      PERIOD_H1, PERIOD_H2, PERIOD_H3, PERIOD_H4, PERIOD_H6, PERIOD_H8, PERIOD_H12, PERIOD_D1, PERIOD_W1, PERIOD_MN1
     };
   for(int i = 0; i < ArraySize(all); i++)
      if(EnumToString(all[i]) == "PERIOD_" + name)
         return all[i];
   return PERIOD_CURRENT;
  }

// Lists the closed positions. Settle() makes its own selection of the history
// right before it reads it, and no event interrupts this function, so the two
// do not disturb each other.
void HandleHistory(const Request &request)
  {
   if(request.days < 1 || request.days > MAX_DAYS || request.count < 1 || request.count > MAX_HISTORY)
     {
      SendError(request.id, ERR_BAD_REQUEST, "history needs days from 1 to " + IntegerToString(MAX_DAYS)
                + " and a count from 1 to " + IntegerToString(MAX_HISTORY));
      return;
     }
   // Everything, because a position can be opened long before the period.
   datetime now = TimeTradeServer();
   if(!HistorySelect(0, now + 86400))
     {
      SendError(request.id, ERR_NOT_READY, "history not ready, try again");
      return;
     }
   // First find the positions, from the newest deal back to the start of the period.
   ClosedPosition slots[HISTORY_SLOTS];
   for(int i = 0; i < HISTORY_SLOTS; i++)
      slots[i].ticket = 0;
   int found[];
   bool more = false;
   long from = ((long)now - request.days * 86400) * 1000;
   int total = HistoryDealsTotal();
   for(int i = total - 1; i >= 0 && !more; i--)
     {
      ulong deal = HistoryDealGetTicket(i);
      if(HistoryDealGetInteger(deal, DEAL_TIME_MSC) < from)
         break;
      ulong ticket = HistoryDealGetInteger(deal, DEAL_POSITION_ID);
      if(ticket == 0 || !IsTrade(deal) || HistoryDealGetInteger(deal, DEAL_ENTRY) == DEAL_ENTRY_IN)
         continue;
      int slot = FindSlot(slots, ticket);
      if(slots[slot].ticket != 0)
         continue;
      int size = ArraySize(found);
      more = size == request.count;
      if(more)
         continue;
      ArrayResize(found, size + 1, MAX_HISTORY);
      found[size] = slot;
      ClosedPosition empty = {};
      slots[slot] = empty;
      slots[slot].ticket = ticket;
     }
   // Then add up all their deals, oldest first.
   for(int i = 0; i < total && ArraySize(found) > 0; i++)
     {
      Beat();
      ulong deal = HistoryDealGetTicket(i);
      ulong ticket = HistoryDealGetInteger(deal, DEAL_POSITION_ID);
      if(ticket == 0)
         continue;
      int slot = FindSlot(slots, ticket);
      if(slots[slot].ticket != 0)
         AddDeal(slots[slot], deal);
     }
   g_bad_number = false;
   string data = "{\"items\":[";
   for(int i = 0; i < ArraySize(found); i++)
      StringAdd(data, (i > 0 ? "," : "") + ClosedPositionItem(slots[found[i]]));
   StringAdd(data, "],\"more\":" + Bool(more) + "}");
   SendResult(request.id, data);
  }

// The slot of a position in the hash table, or the free slot where it belongs.
int FindSlot(const ClosedPosition &slots[], const ulong ticket)
  {
   int i = (int)(ticket % HISTORY_SLOTS);
   while(slots[i].ticket != 0 && slots[i].ticket != ticket)
      i = (i + 1) % HISTORY_SLOTS;
   return i;
  }

bool IsTrade(const ulong deal)
  {
   long type = HistoryDealGetInteger(deal, DEAL_TYPE);
   return type == DEAL_TYPE_BUY || type == DEAL_TYPE_SELL;
  }

void AddDeal(ClosedPosition &p, const ulong deal)
  {
   p.profit += HistoryDealGetDouble(deal, DEAL_PROFIT);
   p.swap += HistoryDealGetDouble(deal, DEAL_SWAP);
   p.fee += HistoryDealGetDouble(deal, DEAL_COMMISSION) + HistoryDealGetDouble(deal, DEAL_FEE);
   if(!IsTrade(deal))
      return;
   long entry = HistoryDealGetInteger(deal, DEAL_ENTRY);
   long ms = HistoryDealGetInteger(deal, DEAL_TIME_MSC);
   bool buy = HistoryDealGetInteger(deal, DEAL_TYPE) == DEAL_TYPE_BUY;
   double price = HistoryDealGetDouble(deal, DEAL_PRICE);
   double in = 0, out = 0, vol = HistoryDealGetDouble(deal, DEAL_VOLUME);
   if(entry == DEAL_ENTRY_IN)
      in = vol;
   else if(entry == DEAL_ENTRY_INOUT)
     {
      // A reversal on a netting account closes what is open and opens the rest.
      out = MathMin(vol, MathMax(p.rest, 0));
      in = vol - out;
     }
   else
      out = vol;
   if(StringLen(p.s) == 0) // It starts as NULL, which is not equal to "".
     {
      p.s = HistoryDealGetString(deal, DEAL_SYMBOL);
      p.magic = HistoryDealGetInteger(deal, DEAL_MAGIC);
      // Without the entry in the history: the opposite of the closing deal.
      p.buy = entry == DEAL_ENTRY_IN ? buy : !buy;
     }
   if(entry == DEAL_ENTRY_IN && p.open_ms == 0)
      p.open_ms = ms;
   if(entry != DEAL_ENTRY_IN)
     {
      long reason = HistoryDealGetInteger(deal, DEAL_REASON);
      p.by = reason == DEAL_REASON_SL ? "sl" : reason == DEAL_REASON_TP ? "tp" : reason == DEAL_REASON_SO ? "so" : "other";
      p.close_ms = ms;
     }
   p.rest = NormalizeDouble(p.rest + in - out, 8);
   p.opened += in;
   p.open_value += in * price;
   p.closed += out;
   p.close_value += out * price;
  }

// The open price and time are 0 when the history no longer holds the entry.
string ClosedPositionItem(const ClosedPosition &p)
  {
   return StringFormat("{\"ticket\":%I64u,\"s\":%s,\"side\":\"%s\",\"vol\":%s,\"open\":%s,\"close\":%s,\"open_ms\":%I64d,\"close_ms\":%I64d,",
                       p.ticket, Quote(p.s), p.buy ? "buy" : "sell", Num(NormalizeDouble(p.closed, 8)),
                       Num(p.opened > 0 ? NormalizeDouble(p.open_value / p.opened, 8) : 0),
                       Num(p.closed > 0 ? NormalizeDouble(p.close_value / p.closed, 8) : 0), p.open_ms, p.close_ms)
          + StringFormat("\"profit\":%s,\"swap\":%s,\"fee\":%s,\"by\":\"%s\",\"magic\":%I64d}",
                         Num(NormalizeDouble(p.profit, 8)), Num(NormalizeDouble(p.swap, 8)), Num(NormalizeDouble(p.fee, 8)), p.by, p.magic);
  }

//--- trading

void HandleTrade(const Request &request)
  {
   string refusal = TradeRefusal();
   if(refusal != "")
     {
      SendError(request.id, ERR_REFUSED, refusal);
      return;
     }
   MqlTradeRequest order = {};
   ulong position = 0;
   string error = "";
   int code = ERR_INVALID;
   if(request.t == "open")
      code = PrepareOpen(request, order, error);
   else if(request.t == "modify")
      code = PrepareModify(request, order, error);
   else if(request.t == "close")
      code = PrepareClose(request, order, position, error);
   else
      code = PrepareCancel(request, order, error);
   if(code != 0)
     {
      SendError(request.id, code, error);
      return;
     }
   SendTrade(request.id, order, position);
  }

// Starts an Expert Advisor that may trade. Only a program that may trade itself can pass
// that permission on, so this is the only way to get one. The chart must have none yet.
void HandleExpert(const Request &request)
  {
   string refusal = TradeRefusal();
   string expert;
   if(refusal != "")
      SendError(request.id, ERR_REFUSED, refusal);
   else if(Has(request, "chart") && !ChartGetString(request.chart, CHART_EXPERT_NAME, expert))
      SendError(request.id, ERR_NOT_READY, "the chart is not ready"); // it was just opened
   else if(!Has(request, "chart") || request.chart == ChartID() || StringLen(expert) > 0)
      SendError(request.id, ERR_BAD_REQUEST, "expert needs a chart without an Expert Advisor");
   else if(!ChartApplyTemplate(request.chart, EXPERT_TEMPLATE))
      SendError(request.id, ERR_INVALID, "the template was refused, error " + IntegerToString(GetLastError()));
   else
     {
      ChartRedraw(request.chart); // without it the terminal may not apply it for minutes
      g_bad_number = false;
      SendResult(request.id, "null");
     }
  }

// Why trading is not allowed right now, empty when it is.
string TradeRefusal()
  {
   long login = AccountInfoInteger(ACCOUNT_LOGIN);
   if(login == 0 || login != g_verified_login || AccountInfoString(ACCOUNT_CURRENCY) == "" || !TerminalInfoInteger(TERMINAL_CONNECTED))
      return "no confirmed connection to the trade server";
   if(AccountInfoInteger(ACCOUNT_TRADE_MODE) != ACCOUNT_TRADE_MODE_DEMO)
      return "not a demo account";
   if(!TerminalInfoInteger(TERMINAL_TRADE_ALLOWED) || !MQLInfoInteger(MQL_TRADE_ALLOWED))
      return "trading is off in the terminal";
   if(!AccountInfoInteger(ACCOUNT_TRADE_ALLOWED) || !AccountInfoInteger(ACCOUNT_TRADE_EXPERT))
      return "trading is off for this account";
   return "";
  }

// The only place that sends to the trade server. Nothing is ever sent twice.
void SendTrade(const long id, MqlTradeRequest &order, const ulong position)
  {
   order.magic = MAGIC;
   MqlTradeResult result = {};
   string refusal = TradeRefusal();
   if(refusal != "")
     {
      SendError(id, ERR_REFUSED, refusal);
      return;
     }
   ResetLastError();
   if(!OrderSendAsync(order, result))
     {
      uint retcode = result.retcode >= 10000 ? result.retcode : TRADE_RETCODE_ERROR;
      SendError(id, (int)retcode, RetcodeText(retcode, result.comment) + ", error " + IntegerToString(GetLastError()));
      return;
     }
   int i = ArraySize(g_trades);
   ArrayResize(g_trades, i + 1);
   g_trades[i].id = id;
   g_trades[i].request_id = result.request_id;
   g_trades[i].deadline = GetTickCount64() + TRADE_TIMEOUT;
   g_trades[i].request = order;
   g_trades[i].position = position;
   g_trades[i].retcode = 0;
  }

void OnTradeTransaction(const MqlTradeTransaction &trans, const MqlTradeRequest &request, const MqlTradeResult &result)
  {
   g_trade_changed = true;
   if(trans.type != TRADE_TRANSACTION_REQUEST)
      return;
   int i = ArraySize(g_trades) - 1;
   while(i >= 0 && g_trades[i].request_id != result.request_id)
      i--;
   if(i < 0)
     {
      Print("trade result without a waiting request: request_id ", result.request_id, ", retcode ", result.retcode, ", order ", result.order);
      return;
     }
   g_trades[i].retcode = result.retcode >= 10000 ? result.retcode : TRADE_RETCODE_ERROR;
   g_trades[i].comment = result.comment;
   g_trades[i].order = result.order;
   g_trades[i].price = result.price;
   g_trades[i].vol = result.volume;
   SettleTrades();
  }

void SettleTrades()
  {
   for(int i = ArraySize(g_trades) - 1; i >= 0; i--)
     {
      Trade trade = g_trades[i];
      if(Settle(trade))
         ArrayRemove(g_trades, i, 1);
     }
  }

// Answers a trade when its outcome is known or its time is up.
bool Settle(const Trade &trade)
  {
   bool expired = GetTickCount64() >= trade.deadline;
   if(trade.retcode == 0)
     {
      if(expired)
         FailTrade(trade, ERR_UNKNOWN_OUTCOME, "the trade server did not confirm in time, the order may still be executed");
      return expired;
     }
   if(trade.retcode != TRADE_RETCODE_DONE && trade.retcode != TRADE_RETCODE_PLACED && trade.retcode != TRADE_RETCODE_DONE_PARTIAL)
     {
      FailTrade(trade, (int)trade.retcode, RetcodeText(trade.retcode, trade.comment));
      return true;
     }
   if(trade.request.action != TRADE_ACTION_DEAL)
     {
      ulong ticket = trade.request.action == TRADE_ACTION_PENDING ? trade.order
                     : trade.request.action == TRADE_ACTION_SLTP ? trade.request.position : trade.request.order;
      FinishTrade(trade, ticket, trade.request.price, trade.request.volume);
      return true;
     }

   // The deals hold the executed price and volume; they can arrive after the answer.
   // A new position has the ticket of the order that opened it as identifier.
   double vol = 0, value = 0;
   if(trade.order != 0 && HistorySelectByPosition(trade.position != 0 ? trade.position : trade.order))
      for(int i = HistoryDealsTotal() - 1; i >= 0; i--)
        {
         ulong deal = HistoryDealGetTicket(i);
         if(deal == 0 || HistoryDealGetInteger(deal, DEAL_ORDER) != (long)trade.order)
            continue;
         vol += HistoryDealGetDouble(deal, DEAL_VOLUME);
         value += HistoryDealGetDouble(deal, DEAL_VOLUME) * HistoryDealGetDouble(deal, DEAL_PRICE);
        }
   double expected = trade.retcode == TRADE_RETCODE_DONE_PARTIAL && trade.vol > 0 ? trade.vol : trade.request.volume;
   if(vol < expected - 1e-8 && !expired)
      return false;
   ulong ticket = trade.request.position != 0 ? trade.request.position : trade.order;
   if(vol > 0)
      FinishTrade(trade, ticket, NormalizeDouble(value / vol, 8), NormalizeDouble(vol, 8));
   else if(trade.retcode != TRADE_RETCODE_PLACED && trade.price > 0 && trade.vol > 0)
      FinishTrade(trade, ticket, trade.price, trade.vol);
   else
      FailTrade(trade, ERR_UNKNOWN_OUTCOME, "the trade server accepted the order, but no deal arrived in time");
   return true;
  }

void FailTrade(const Trade &trade, const int code, const string msg)
  {
   if(trade.id < 0)
      Print("trade of a closed connection: code ", code, ", ", msg);
   else
      SendError(trade.id, code, msg);
  }

void FinishTrade(const Trade &trade, const ulong ticket, const double price, const double vol)
  {
   if(trade.id < 0)
     {
      Print("trade of a closed connection done, ticket ", ticket);
      return;
     }
   g_bad_number = false;
   string data = StringFormat("{\"ticket\":%I64u,\"price\":%s,\"vol\":%s}", ticket, Num(price), Num(vol));
   SendResult(trade.id, data);
  }

string RetcodeText(const uint retcode, const string comment)
  {
   return comment != "" ? comment : "trade server retcode " + IntegerToString(retcode);
  }

// The Prepare functions return 0, or an error code with its text in `error`.

int PrepareOpen(const Request &request, MqlTradeRequest &order, string &error)
  {
   bool buy = request.side == "buy";
   bool market = request.type == "market", limit = request.type == "limit";
   if(!Has(request, "s side type vol price sl tp") || (!buy && request.side != "sell") || (!market && !limit && request.type != "stop"))
     {
      error = "open needs s, side, type, vol, price, sl and tp";
      return ERR_BAD_REQUEST;
     }
   string s = request.s;
   if(!SymbolSelect(s, true))
     {
      error = "unknown symbol";
      return ERR_UNKNOWN_SYMBOL;
     }
   MqlTick tick;
   if(!SymbolInfoTick(s, tick) || tick.bid <= 0 || tick.ask <= 0)
     {
      error = "no price yet, nothing was sent";
      return ERR_NOT_READY;
     }
   long mode = SymbolInfoInteger(s, SYMBOL_TRADE_MODE);
   long types = SymbolInfoInteger(s, SYMBOL_ORDER_MODE);
   double level = LevelDistance(s, SYMBOL_TRADE_STOPS_LEVEL);
   double distance = buy ? request.price - tick.ask : tick.bid - request.price; // for a stop order
   if(limit)
      distance = buy ? tick.ask - request.price : request.price - tick.bid;
   if(mode != SYMBOL_TRADE_MODE_FULL && mode != (buy ? SYMBOL_TRADE_MODE_LONGONLY : SYMBOL_TRADE_MODE_SHORTONLY))
      error = "this symbol cannot be opened in this direction";
   else if((types & (market ? SYMBOL_ORDER_MARKET : limit ? SYMBOL_ORDER_LIMIT : SYMBOL_ORDER_STOP)) == 0)
      error = "this order type is not allowed for this symbol";
   else if(!SessionOpen(s))
      error = "the market is closed";
   else if((error = VolumeError(s, request.vol)) != "")
      return ERR_INVALID;
   else if(market && request.price != 0)
      error = "price must be 0 for a market order";
   else if(!market && !PriceFits(s, request.price))
      error = "price does not fit the tick size";
   else if(!market && TooClose(s, distance, level))
      error = "price is on the wrong side of the market or too close to it";
   else
      error = StopsError(s, buy, market ? (buy ? tick.bid : tick.ask) : request.price, request.sl, request.tp, 0, 0);
   if(error != "")
      return ERR_INVALID;

   order.action = market ? TRADE_ACTION_DEAL : TRADE_ACTION_PENDING;
   order.symbol = s;
   order.volume = request.vol;
   order.sl = request.sl;
   order.tp = request.tp;
   order.type_time = ORDER_TIME_GTC;
   if(market)
     {
      order.type = buy ? ORDER_TYPE_BUY : ORDER_TYPE_SELL;
      order.price = buy ? tick.ask : tick.bid;
      order.type_filling = MarketFilling(s);
     }
   else
     {
      order.type = limit ? (buy ? ORDER_TYPE_BUY_LIMIT : ORDER_TYPE_SELL_LIMIT) : (buy ? ORDER_TYPE_BUY_STOP : ORDER_TYPE_SELL_STOP);
      order.price = request.price;
      order.type_filling = ORDER_FILLING_RETURN;
     }
   return 0;
  }

int PrepareModify(const Request &request, MqlTradeRequest &order, string &error)
  {
   if(!Has(request, "ticket sl tp price"))
     {
      error = "modify needs ticket, sl, tp and price";
      return ERR_BAD_REQUEST;
     }
   MqlTick tick;
   if(PositionSelectByTicket(request.ticket))
     {
      string s = PositionGetString(POSITION_SYMBOL);
      bool buy = PositionGetInteger(POSITION_TYPE) == POSITION_TYPE_BUY;
      double sl = PositionGetDouble(POSITION_SL), tp = PositionGetDouble(POSITION_TP);
      if(!SymbolInfoTick(s, tick))
        {
         error = "no price yet, nothing was sent";
         return ERR_NOT_READY;
        }
      double market = buy ? tick.bid : tick.ask;
      if(request.price != 0)
         error = "price must be 0 for a position";
      else if(PositionFrozen(s, buy, market, sl, tp))
         error = "the position is too close to its SL or TP to change it";
      else
         error = StopsError(s, buy, market, request.sl, request.tp, sl, tp);
      if(error != "")
         return ERR_INVALID;
      order.action = TRADE_ACTION_SLTP;
      order.position = request.ticket;
      order.symbol = s;
      order.volume = PositionGetDouble(POSITION_VOLUME);
      order.price = PositionGetDouble(POSITION_PRICE_OPEN);
      order.sl = request.sl;
      order.tp = request.tp;
      return 0;
     }
   if(!SelectPending(request.ticket))
     {
      error = "unknown ticket";
      return ERR_UNKNOWN_TICKET;
     }
   string s = OrderGetString(ORDER_SYMBOL);
   ENUM_ORDER_TYPE type = (ENUM_ORDER_TYPE)OrderGetInteger(ORDER_TYPE);
   if(!SymbolInfoTick(s, tick))
     {
      error = "no price yet, nothing was sent";
      return ERR_NOT_READY;
     }
   bool buy = type == ORDER_TYPE_BUY_LIMIT || type == ORDER_TYPE_BUY_STOP;
   bool below = type == ORDER_TYPE_BUY_LIMIT || type == ORDER_TYPE_SELL_STOP; // the order price is below the market
   double market = buy ? tick.ask : tick.bid;
   double old = OrderGetDouble(ORDER_PRICE_OPEN);
   // With a new order price the distances of unchanged stops count too.
   bool moved = request.price != old;
   if(type == ORDER_TYPE_BUY_STOP_LIMIT || type == ORDER_TYPE_SELL_STOP_LIMIT)
      error = "a stop limit order cannot be changed, it has a second price";
   else if(OrderFrozen(s, market, old))
      error = "the order is too close to the market to change it";
   else if(!PriceFits(s, request.price))
      error = "price does not fit the tick size";
   else if(moved && TooClose(s, below ? market - request.price : request.price - market, LevelDistance(s, SYMBOL_TRADE_STOPS_LEVEL)))
      error = "price is on the wrong side of the market or too close to it";
   else
      error = StopsError(s, buy, request.price, request.sl, request.tp,
                         moved ? 0 : OrderGetDouble(ORDER_SL), moved ? 0 : OrderGetDouble(ORDER_TP));
   if(error != "")
      return ERR_INVALID;
   order.action = TRADE_ACTION_MODIFY;
   order.order = request.ticket;
   order.symbol = s;
   order.volume = OrderGetDouble(ORDER_VOLUME_CURRENT);
   order.type = type;
   order.price = request.price;
   order.sl = request.sl;
   order.tp = request.tp;
   order.type_filling = (ENUM_ORDER_TYPE_FILLING)OrderGetInteger(ORDER_TYPE_FILLING);
   order.type_time = (ENUM_ORDER_TYPE_TIME)OrderGetInteger(ORDER_TYPE_TIME);
   order.expiration = (datetime)OrderGetInteger(ORDER_TIME_EXPIRATION);
   return 0;
  }

int PrepareClose(const Request &request, MqlTradeRequest &order, ulong &position, string &error)
  {
   if(!Has(request, "ticket vol"))
     {
      error = "close needs ticket and vol";
      return ERR_BAD_REQUEST;
     }
   if(!PositionSelectByTicket(request.ticket))
     {
      error = "unknown ticket";
      return ERR_UNKNOWN_TICKET;
     }
   string s = PositionGetString(POSITION_SYMBOL);
   bool buy = PositionGetInteger(POSITION_TYPE) == POSITION_TYPE_BUY;
   double total = PositionGetDouble(POSITION_VOLUME);
   double rest = total - request.vol;
   MqlTick tick;
   if(!SymbolInfoTick(s, tick))
     {
      error = "no price yet, nothing was sent";
      return ERR_NOT_READY;
     }
   double market = buy ? tick.bid : tick.ask;
   if(PositionFrozen(s, buy, market, PositionGetDouble(POSITION_SL), PositionGetDouble(POSITION_TP)))
      error = "the position is too close to its SL or TP to close it";
   else if(request.vol != 0 && MathAbs(rest) > 1e-8)
     {
      error = VolumeError(s, request.vol);
      if(error == "" && rest < 0)
         error = "volume is larger than the position";
      else if(error == "" && rest < SymbolInfoDouble(s, SYMBOL_VOLUME_MIN) - 1e-8)
         error = "the rest of the position would be below the minimum volume";
     }
   if(error != "")
      return ERR_INVALID;
   position = PositionGetInteger(POSITION_IDENTIFIER);
   order.action = TRADE_ACTION_DEAL;
   order.position = request.ticket;
   order.symbol = s;
   order.volume = request.vol == 0 ? total : request.vol;
   order.type = buy ? ORDER_TYPE_SELL : ORDER_TYPE_BUY;
   order.price = market;
   order.type_filling = MarketFilling(s);
   return 0;
  }

int PrepareCancel(const Request &request, MqlTradeRequest &order, string &error)
  {
   if(!Has(request, "ticket"))
     {
      error = "cancel needs ticket";
      return ERR_BAD_REQUEST;
     }
   if(!SelectPending(request.ticket))
     {
      error = "unknown ticket";
      return ERR_UNKNOWN_TICKET;
     }
   string s = OrderGetString(ORDER_SYMBOL);
   double price = OrderGetDouble(ORDER_PRICE_OPEN);
   bool buy = StringFind(OrderTypeName(OrderGetInteger(ORDER_TYPE)), "buy") == 0;
   MqlTick tick;
   if(SymbolInfoTick(s, tick) && OrderFrozen(s, buy ? tick.ask : tick.bid, price))
     {
      error = "the order is too close to the market to cancel it";
      return ERR_INVALID;
     }
   order.action = TRADE_ACTION_REMOVE;
   order.order = request.ticket;
   order.symbol = s;
   order.volume = OrderGetDouble(ORDER_VOLUME_CURRENT);
   order.price = price;
   return 0;
  }

bool SelectPending(const ulong ticket)
  {
   return OrderSelect(ticket) && OrderTypeName(OrderGetInteger(ORDER_TYPE)) != "";
  }

// True when the request has all the fields in `names`, separated by spaces.
bool Has(const Request &request, const string names)
  {
   string list[];
   for(int i = StringSplit(names, ' ', list) - 1; i >= 0; i--)
      if(StringFind(" " + request.seen, " " + list[i] + " ") < 0)
         return false;
   return true;
  }

// FOK first: it never fills only a part.
ENUM_ORDER_TYPE_FILLING MarketFilling(const string s)
  {
   long modes = SymbolInfoInteger(s, SYMBOL_FILLING_MODE);
   if((modes & SYMBOL_FILLING_FOK) != 0)
      return ORDER_FILLING_FOK;
   return (modes & SYMBOL_FILLING_IOC) != 0 ? ORDER_FILLING_IOC : ORDER_FILLING_RETURN;
  }

bool SessionOpen(const string s)
  {
   datetime now = TimeTradeServer();
   MqlDateTime date;
   TimeToStruct(now, date);
   long second = (long)now % 86400;
   datetime from, to;
   for(int i = 0; SymbolInfoSessionTrade(s, (ENUM_DAY_OF_WEEK)date.day_of_week, i, from, to); i++)
      if(second >= (long)from && second < (long)to)
         return true;
   return false;
  }

bool IsMultiple(const double value, const double step)
  {
   return step > 0 && MathAbs(value / step - MathRound(value / step)) < 1e-6;
  }

string VolumeError(const string s, const double vol)
  {
   double min = SymbolInfoDouble(s, SYMBOL_VOLUME_MIN), max = SymbolInfoDouble(s, SYMBOL_VOLUME_MAX);
   if(vol < min - 1e-8 || vol > max + 1e-8)
      return StringFormat("volume must be %.8g to %.8g", min, max);
   if(!IsMultiple(vol, SymbolInfoDouble(s, SYMBOL_VOLUME_STEP)))
      return StringFormat("volume must be a multiple of %.8g", SymbolInfoDouble(s, SYMBOL_VOLUME_STEP));
   return "";
  }

bool PriceFits(const string s, const double price)
  {
   double point = SymbolInfoDouble(s, SYMBOL_POINT);
   return price > 0 && IsMultiple(price, MathMax(SymbolInfoDouble(s, SYMBOL_TRADE_TICK_SIZE), point)) && IsMultiple(price, point);
  }

double LevelDistance(const string s, const ENUM_SYMBOL_INFO_INTEGER level)
  {
   return SymbolInfoInteger(s, level) * SymbolInfoDouble(s, SYMBOL_POINT);
  }

// `distance` is negative on the wrong side of the market.
bool TooClose(const string s, const double distance, const double level)
  {
   double tolerance = SymbolInfoDouble(s, SYMBOL_POINT) / 100;
   return distance <= tolerance || distance < level - tolerance;
  }

// Checks the stops that differ from the old ones. `base` is the price they are measured from.
string StopsError(const string s, const bool buy, const double base, const double sl, const double tp, const double old_sl, const double old_tp)
  {
   double level = LevelDistance(s, SYMBOL_TRADE_STOPS_LEVEL);
   if(sl != 0 && sl != old_sl)
     {
      if(!PriceFits(s, sl))
         return "SL does not fit the tick size";
      if(TooClose(s, buy ? base - sl : sl - base, level))
         return "SL is on the wrong side or too close";
     }
   if(tp != 0 && tp != old_tp)
     {
      if(!PriceFits(s, tp))
         return "TP does not fit the tick size";
      if(TooClose(s, buy ? tp - base : base - tp, level))
         return "TP is on the wrong side or too close";
     }
   return "";
  }

bool PositionFrozen(const string s, const bool buy, const double market, const double sl, const double tp)
  {
   double level = LevelDistance(s, SYMBOL_TRADE_FREEZE_LEVEL);
   return level > 0 && ((sl != 0 && (buy ? market - sl : sl - market) <= level) || (tp != 0 && (buy ? tp - market : market - tp) <= level));
  }

bool OrderFrozen(const string s, const double market, const double price)
  {
   double level = LevelDistance(s, SYMBOL_TRADE_FREEZE_LEVEL);
   return level > 0 && MathAbs(market - price) <= level;
  }

//--- JSON output

string Bool(const bool value) { return value ? "true" : "false"; }

string Num(const double value)
  {
   if(!MathIsValidNumber(value))
     {
      g_bad_number = true;
      return "0";
     }
   return StringFormat("%.15g", value);
  }

string Quote(const string text)
  {
   string out = text;
   StringReplace(out, "\\", "\\\\");
   StringReplace(out, "\"", "\\\"");
   for(int i = StringLen(out) - 1; i >= 0; i--)
     {
      ushort c = StringGetCharacter(out, i);
      if(c < 32)
         out = StringSubstr(out, 0, i) + StringFormat("\\u%04x", c) + StringSubstr(out, i + 1);
     }
   return "\"" + out + "\"";
  }

//--- JSON input

// Returns false when the line is not a valid object or a known field has the
// wrong type. Fields found before the error are kept, so `id` may be usable.
bool ParseRequest(const string line, Request &request)
  {
   request.id = -1;
   request.count = 0;
   request.days = 0;
   request.has_symbols = false;
   request.ticket = 0;
   request.chart = 0;
   request.vol = request.price = request.sl = request.tp = 0;
   request.seen = "";
   bool fields_ok = true;
   int pos = 0;
   if(!Accept(line, pos, '{'))
      return false;
   if(!Accept(line, pos, '}'))
     {
      do
        {
         string key;
         SkipSpace(line, pos);
         if(!ParseString(line, pos, key) || !Accept(line, pos, ':'))
            return false;
         SkipSpace(line, pos);
         int start = pos;
         bool known = true, ok = false;
         if(key == "id")
            ok = ParseInteger(line, pos, request.id);
         else if(key == "count")
            ok = ParseInteger(line, pos, request.count);
         else if(key == "days")
            ok = ParseInteger(line, pos, request.days);
         else if(key == "ticket")
            ok = ParseInteger(line, pos, request.ticket);
         else if(key == "chart")
            ok = ParseInteger(line, pos, request.chart);
         else if(key == "t")
            ok = ParseString(line, pos, request.t);
         else if(key == "s")
            ok = ParseString(line, pos, request.s);
         else if(key == "tf")
            ok = ParseString(line, pos, request.tf);
         else if(key == "side")
            ok = ParseString(line, pos, request.side);
         else if(key == "type")
            ok = ParseString(line, pos, request.type);
         else if(key == "vol")
            ok = ParseNumber(line, pos, request.vol);
         else if(key == "price")
            ok = ParseNumber(line, pos, request.price);
         else if(key == "sl")
            ok = ParseNumber(line, pos, request.sl);
         else if(key == "tp")
            ok = ParseNumber(line, pos, request.tp);
         else if(key == "symbols")
            ok = request.has_symbols = ParseStrings(line, pos, request.symbols);
         else
            known = false;
         if(ok)
            request.seen += key + " ";
         else
           {
            // A field of another type, or an unknown one: skip its value.
            if(known)
               fields_ok = false;
            pos = start;
            if(!SkipValue(line, pos, 0))
               return false;
           }
        }
      while(Accept(line, pos, ','));
      if(!Accept(line, pos, '}'))
         return false;
     }
   SkipSpace(line, pos);
   return fields_ok && pos == StringLen(line);
  }

// 0 at the end of the text.
ushort At(const string text, const int pos)
  {
   return pos < StringLen(text) ? StringGetCharacter(text, pos) : (ushort)0;
  }

void SkipSpace(const string text, int &pos)
  {
   while(At(text, pos) == ' ' || At(text, pos) == '\t' || At(text, pos) == '\r' || At(text, pos) == '\n')
      pos++;
  }

bool Accept(const string text, int &pos, const ushort c)
  {
   SkipSpace(text, pos);
   if(At(text, pos) != c)
      return false;
   pos++;
   return true;
  }

bool ParseString(const string text, int &pos, string &value)
  {
   value = "";
   if(At(text, pos) != '"')
      return false;
   while(true)
     {
      ushort c = At(text, ++pos);
      if(c < 32)
         return false;
      if(c == '"')
         break;
      if(c == '\\')
        {
         c = At(text, ++pos);
         if(c == 'b')
            c = 8;
         else if(c == 'f')
            c = 12;
         else if(c == 'n')
            c = '\n';
         else if(c == 'r')
            c = '\r';
         else if(c == 't')
            c = '\t';
         else if(c == 'u')
           {
            // A surrogate pair is two escapes and two characters here too.
            c = 0;
            for(int i = 0; i < 4; i++)
              {
               int digit = HexDigit(At(text, ++pos));
               if(digit < 0)
                  return false;
               c = (ushort)(c * 16 + digit);
              }
            if(c == 0)
               return false; // an MQL5 string cannot hold it
           }
         else if(c != '"' && c != '\\' && c != '/')
            return false;
        }
      value += ShortToString(c);
     }
   pos++;
   return true;
  }

int HexDigit(const ushort c)
  {
   if(c >= '0' && c <= '9')
      return c - '0';
   if(c >= 'a' && c <= 'f')
      return c - 'a' + 10;
   if(c >= 'A' && c <= 'F')
      return c - 'A' + 10;
   return -1;
  }

// A non-negative integer of at most 18 digits.
bool ParseInteger(const string text, int &pos, long &value)
  {
   long number = 0;
   int start = pos;
   while(At(text, pos) >= '0' && At(text, pos) <= '9')
      number = number * 10 + (At(text, pos++) - '0');
   ushort next = At(text, pos);
   if(pos == start || pos - start > 18 || next == '.' || next == 'e' || next == 'E')
      return false;
   value = number;
   return true;
  }

int SkipDigits(const string text, int &pos)
  {
   int start = pos;
   while(At(text, pos) >= '0' && At(text, pos) <= '9')
      pos++;
   return pos - start;
  }

bool ParseNumber(const string text, int &pos, double &value)
  {
   int start = pos;
   if(At(text, pos) == '-')
      pos++;
   if(SkipDigits(text, pos) == 0)
      return false;
   if(At(text, pos) == '.')
     {
      pos++;
      if(SkipDigits(text, pos) == 0)
         return false;
     }
   if(At(text, pos) == 'e' || At(text, pos) == 'E')
     {
      pos++;
      if(At(text, pos) == '-' || At(text, pos) == '+')
         pos++;
      if(SkipDigits(text, pos) == 0)
         return false;
     }
   value = StringToDouble(StringSubstr(text, start, pos - start));
   return MathIsValidNumber(value);
  }

bool ParseStrings(const string text, int &pos, string &values[])
  {
   ArrayResize(values, 0);
   if(!Accept(text, pos, '['))
      return false;
   if(Accept(text, pos, ']'))
      return true;
   do
     {
      int size = ArraySize(values);
      ArrayResize(values, size + 1, 64);
      SkipSpace(text, pos);
      if(!ParseString(text, pos, values[size]))
         return false;
     }
   while(Accept(text, pos, ','));
   return Accept(text, pos, ']');
  }

bool SkipValue(const string text, int &pos, const int depth)
  {
   SkipSpace(text, pos);
   ushort c = At(text, pos);
   string ignored;
   if(c == '"')
      return ParseString(text, pos, ignored);
   if(c == '{' || c == '[')
     {
      ushort end = c == '{' ? '}' : ']';
      pos++;
      if(depth >= 16)
         return false;
      if(Accept(text, pos, end))
         return true;
      do
        {
         SkipSpace(text, pos);
         if(c == '{' && (!ParseString(text, pos, ignored) || !Accept(text, pos, ':')))
            return false;
         if(!SkipValue(text, pos, depth + 1))
            return false;
        }
      while(Accept(text, pos, ','));
      return Accept(text, pos, end);
     }
   // A number, true, false or null.
   int start = pos;
   while((At(text, pos) >= '0' && At(text, pos) <= '9') || (At(text, pos) >= 'a' && At(text, pos) <= 'z')
         || At(text, pos) == '-' || At(text, pos) == '+' || At(text, pos) == '.' || At(text, pos) == 'E')
      pos++;
   return pos > start;
  }
