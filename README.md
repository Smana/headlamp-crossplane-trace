# headlamp-crossplane-trace

A Headlamp plugin for Crossplane v2 that answers one question: why is this composite resource not Ready? It lists composite resources (failing first), traces each composite down to its managed resources with rolled-up conditions and events, and feeds the same tree into Headlamp's map.
